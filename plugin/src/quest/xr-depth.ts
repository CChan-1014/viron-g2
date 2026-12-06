// Reads the WebXR depth of a Meta Quest 3 as world points.
//
// WebXR gives depth in one of two ways:
//   cpu-optimized  getDepthInMeters(u, v) for each sample
//   gpu-optimized  a texture (the Quest uses this). It is drawn into a small
//                  framebuffer that holds millimetres in two bytes, and read
//                  back with readPixels.
// The reader asks for both and uses what the browser gives.
//
// The depth comes from the view of the depth sensor. If the browser gives
// its own projection and pose for it (`projectionMatrix`, `transform`, as the
// Quest does), these are used; else the projection and pose of the eye.
//
// The vertical direction of a depth texture is not the same in every
// browser. The reader finds it by itself: in the first frames it changes the
// samples into points both ways, and keeps the way that puts the most points
// on the floor (y = 0 in a 'local-floor' space) and the fewest below it.

import { lookOf, placeOf, unproject, type Mat4, type Vec3 } from '../sense/depth.ts'

export const GRID = { w: 128, h: 96 } // depth samples in each frame

export interface DepthPoints {
  points: Float32Array
  count: number
  cam: Vec3
  look: Vec3
}

// Fields of the WebXR depth API. The TypeScript DOM library does not have all
// of them, so they are typed here.
interface DepthInfoBase {
  width: number
  height: number
  rawValueToMeters: number
  normDepthBufferFromNormView: XRRigidTransform
  projectionMatrix?: Float32Array // newer spec: the view of the depth sensor
  transform?: XRRigidTransform
  depthNear?: number // Quest: the texture holds depth-buffer values, not metres
  depthFar?: number
}
interface CpuDepthInfo extends DepthInfoBase {
  getDepthInMeters(x: number, y: number): number
}
interface GpuDepthInfo extends DepthInfoBase {
  texture: WebGLTexture
  textureType?: 'texture' | 'texture-array'
  imageIndex?: number | null
}

const VS = `#version 300 es
in vec2 pos;
void main() { gl_Position = vec4(pos, 0.0, 1.0); }`

// The fragment shader writes millimetres into two bytes: R high, G low.
// B = 1 marks a valid sample.
function fragmentShader(array: boolean, uint: boolean): string {
  const sampler = `${uint ? 'u' : ''}sampler2D${array ? 'Array' : ''}`
  const fetch = array ? 'texture(depth, vec3(uv, float(layer)))' : 'texture(depth, uv)'
  return `#version 300 es
precision highp float;
precision highp int;
precision highp ${sampler};
uniform ${sampler} depth;
uniform int layer;
uniform mat4 bufferFromView;
uniform vec2 size;
uniform float scale;    // raw value to metres
uniform int encoding;   // 0 float (R), 1 luminance-alpha (two bytes), 2 unsigned int
uniform float near;     // > 0: the value is a depth-buffer value in 0...1
uniform float far;      // < 0: no far plane
out vec4 color;
void main() {
  vec2 view = gl_FragCoord.xy / size;
  vec2 uv = (bufferFromView * vec4(view, 0.0, 1.0)).xy;
  ${uint ? 'uvec4' : 'vec4'} s = ${fetch};
  float raw = ${uint ? 'float(s.r)' : 'encoding == 1 ? (s.r * 255.0 + s.a * 255.0 * 256.0) : s.r'};
  float m;
  if (near > 0.0) {
    float z = raw * 2.0 - 1.0;
    m = far > 0.0 ? 2.0 * near * far / (far + near - z * (far - near)) : 2.0 * near / (1.0 - z);
  } else {
    m = raw * scale;
  }
  float mm = clamp(m * 1000.0, 0.0, 65535.0);
  bool ok = m > 0.0 && m < 60.0 && raw > 0.0;
  color = ok ? vec4(floor(mm / 256.0) / 255.0, mod(floor(mm), 256.0) / 255.0, 1.0, 1.0) : vec4(0.0);
}`
}

export class DepthReader {
  /** null until the vertical direction is known. */
  flipped: boolean | null = null
  /** 'cpu-optimized' or 'gpu-optimized', from the session. */
  readonly usage: string
  readonly format: string

  private gl: WebGL2RenderingContext
  private binding: XRWebGLBinding | null
  private fbo: WebGLFramebuffer | null = null
  private target: WebGLTexture | null = null
  private quad: WebGLBuffer | null = null
  private programs = new Map<string, WebGLProgram>()
  private pixels = new Uint8Array(GRID.w * GRID.h * 4)
  private metres = new Float32Array(GRID.w * GRID.h)
  private points = new Float32Array(GRID.w * GRID.h * 3)
  private votes = 0 // > 0: not flipped is better. < 0: flipped is better.
  private voteFrames = 0

  constructor(gl: WebGL2RenderingContext, session: XRSession) {
    this.gl = gl
    const s = session as XRSession & { depthUsage?: string; depthDataFormat?: string }
    this.usage = s.depthUsage ?? 'none'
    this.format = s.depthDataFormat ?? 'none'
    this.binding = this.usage === 'gpu-optimized' ? new XRWebGLBinding(session, gl) : null
  }

  /** Depth points of one view, or null if this frame has no depth. */
  read(frame: XRFrame, view: XRView): DepthPoints | null {
    let info: DepthInfoBase | null = null
    try {
      info = this.binding
        ? ((this.binding as unknown as { getDepthInformation(v: XRView): GpuDepthInfo | null }).getDepthInformation(view))
        : ((frame as unknown as { getDepthInformation(v: XRView): CpuDepthInfo | null }).getDepthInformation(view))
    } catch {
      return null // no depth in this frame yet
    }
    if (!info) return null
    const ok = this.binding ? this.readGpu(info as GpuDepthInfo) : this.readCpu(info as CpuDepthInfo)
    if (!ok) return null

    const projection: Mat4 = info.projectionMatrix ?? view.projectionMatrix
    const pose: Mat4 = (info.transform ?? view.transform).matrix
    if (this.flipped == null) this.vote(projection, pose)
    const count = this.toPoints(projection, pose, this.flipped ?? false)
    return { points: this.points, count, cam: placeOf(pose), look: lookOf(pose) }
  }

  // `metres` gets the depth of each grid cell, row 0 at the top. 0: no depth.
  private readCpu(info: CpuDepthInfo): boolean {
    const { w, h } = GRID
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        let d = 0
        try {
          d = info.getDepthInMeters((i + 0.5) / w, (j + 0.5) / h)
        } catch {
          d = 0
        }
        this.metres[j * w + i] = Number.isFinite(d) ? d : 0
      }
    }
    return true
  }

  private readGpu(info: GpuDepthInfo): boolean {
    const gl = this.gl
    const { w, h } = GRID
    const array = info.textureType === 'texture-array'
    const uint = this.format === 'unsigned-short'
    const program = this.program(array, uint)
    if (!program) return false
    this.ensureTarget()

    const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null
    const prevViewport = gl.getParameter(gl.VIEWPORT) as Int32Array
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    gl.viewport(0, 0, w, h)
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.useProgram(program)

    const kind = array ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(kind, info.texture)
    // Float and integer textures cannot be filtered.
    gl.texParameteri(kind, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(kind, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.uniform1i(gl.getUniformLocation(program, 'depth'), 0)
    gl.uniform1i(gl.getUniformLocation(program, 'layer'), info.imageIndex ?? 0)
    gl.uniformMatrix4fv(gl.getUniformLocation(program, 'bufferFromView'), false, info.normDepthBufferFromNormView.matrix)
    gl.uniform2f(gl.getUniformLocation(program, 'size'), w, h)
    gl.uniform1f(gl.getUniformLocation(program, 'scale'), info.rawValueToMeters || 0.001)
    gl.uniform1i(gl.getUniformLocation(program, 'encoding'), uint ? 2 : this.format === 'luminance-alpha' ? 1 : 0)
    const near = info.depthNear ?? 0
    const far = info.depthFar != null && Number.isFinite(info.depthFar) ? info.depthFar : -1
    gl.uniform1f(gl.getUniformLocation(program, 'near'), near)
    gl.uniform1f(gl.getUniformLocation(program, 'far'), far)

    const loc = gl.getAttribLocation(program, 'pos')
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad)
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.disableVertexAttribArray(loc)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.pixels)
    gl.bindTexture(kind, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo)
    gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3])

    // readPixels gives the bottom row first. `metres` has the top row first.
    for (let row = 0; row < h; row++) {
      const j = h - 1 - row
      for (let i = 0; i < w; i++) {
        const k = (row * w + i) * 4
        const valid = this.pixels[k + 2] > 0
        this.metres[j * w + i] = valid ? (this.pixels[k] * 256 + this.pixels[k + 1]) / 1000 : 0
      }
    }
    return true
  }

  private toPoints(projection: Mat4, pose: Mat4, flipped: boolean): number {
    const { w, h } = GRID
    let count = 0
    for (let j = 0; j < h; j++) {
      const v = (j + 0.5) / h
      for (let i = 0; i < w; i++) {
        const d = this.metres[j * w + i]
        if (!(d > 0)) continue
        unproject((i + 0.5) / w, flipped ? 1 - v : v, d, projection, pose, this.points, count * 3)
        count++
      }
    }
    return count
  }

  // In a 'local-floor' space the floor is at y = 0. The right direction puts
  // many points there and few below it.
  private vote(projection: Mat4, pose: Mat4): void {
    const score = (flipped: boolean) => {
      const n = this.toPoints(projection, pose, flipped)
      let s = 0
      for (let k = 0; k < n; k++) {
        const y = this.points[k * 3 + 1]
        if (Math.abs(y) < 0.08) s++
        else if (y < -0.3) s--
      }
      return s
    }
    this.votes += Math.sign(score(false) - score(true))
    this.voteFrames++
    if (Math.abs(this.votes) >= 8 || this.voteFrames >= 60) {
      this.flipped = this.votes < 0
      console.log(`viron: depth direction ${this.flipped ? 'flipped' : 'as given'} (votes ${this.votes} in ${this.voteFrames} frames)`)
    }
  }

  private ensureTarget(): void {
    if (this.fbo) return
    const gl = this.gl
    this.target = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.target)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, GRID.w, GRID.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.bindTexture(gl.TEXTURE_2D, null)
    this.fbo = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.target, 0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.quad = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  }

  private program(array: boolean, uint: boolean): WebGLProgram | null {
    const key = `${array}-${uint}`
    const have = this.programs.get(key)
    if (have) return have
    const gl = this.gl
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error('viron: depth shader', gl.getShaderInfoLog(s))
      return s
    }
    const p = gl.createProgram()!
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VS))
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fragmentShader(array, uint)))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error('viron: depth program', gl.getProgramInfoLog(p))
      return null
    }
    this.programs.set(key, p)
    return p
  }
}
