// Draws the HUD in the headset: a panel that stays in front of the eyes
// (head-locked), over the passthrough view. The text is the same as on the
// Even G2 glasses (HudState from policy.ts), in the same layout, but with
// colour: white for information, amber for caution, red for "act now".

import type { HudState } from '../types.ts'

// The panel: 0.8 m wide, 1.3 m in front, a little below the line of sight,
// where it is easy to see and does not cover the way ahead.
const PANEL = { w: 0.8, h: 0.4, ahead: 1.3, down: 0.18 }
const CANVAS = { w: 1152, h: 576 } // 2 x the G2 canvas (576 x 288)
const COLORS = ['#e8f0ff', '#ffbf3c', '#ff4b3c']

const VS = `#version 300 es
in vec2 pos;
uniform mat4 mvp;
out vec2 uv;
void main() {
  uv = vec2(pos.x + 0.5, 0.5 - pos.y);
  gl_Position = mvp * vec4(pos, 0.0, 1.0);
}`
const FS = `#version 300 es
precision mediump float;
in vec2 uv;
uniform sampler2D tex;
out vec4 color;
void main() { color = texture(tex, uv); }`

type M4 = Float32Array

function multiply(a: ArrayLike<number>, b: ArrayLike<number>): M4 {
  const out = new Float32Array(16)
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]
      out[c * 4 + r] = s
    }
  }
  return out
}

/** The panel in the space of the viewer: scale and place. */
const MODEL = new Float32Array([PANEL.w, 0, 0, 0, 0, PANEL.h, 0, 0, 0, 0, 1, 0, 0, -PANEL.down, -PANEL.ahead, 1])

export class HudPanel {
  private gl: WebGL2RenderingContext
  private program: WebGLProgram
  private buffer: WebGLBuffer
  private texture: WebGLTexture
  private canvas = document.createElement('canvas')
  private ctx: CanvasRenderingContext2D
  private shown = ''
  private empty = true

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl
    this.canvas.width = CANVAS.w
    this.canvas.height = CANVAS.h
    this.ctx = this.canvas.getContext('2d')!
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      return s
    }
    this.program = gl.createProgram()!
    gl.attachShader(this.program, compile(gl.VERTEX_SHADER, VS))
    gl.attachShader(this.program, compile(gl.FRAGMENT_SHADER, FS))
    gl.linkProgram(this.program)
    this.buffer = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW)
    this.texture = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  /** The canvas, for a preview on the page outside the headset. */
  get preview(): HTMLCanvasElement {
    return this.canvas
  }

  /** Draws new text into the panel texture, if the text changed. */
  set(s: HudState): void {
    const key = JSON.stringify(s)
    if (key === this.shown) return
    this.shown = key
    const c = this.ctx
    const { w, h } = CANVAS
    c.clearRect(0, 0, w, h)
    this.empty = !s.left && !s.mid && !s.right && !s.foot
    if (!this.empty) {
      const color = COLORS[s.level]
      c.textBaseline = 'middle'
      c.textAlign = 'center'
      // The hazard: large, on a dark plate so that it can be read on any
      // background.
      if (s.mid) {
        const lines = s.mid.split('\n')
        plate(c, w / 2 - 300, 130, 600, 60 + lines.length * 92, s.level)
        c.fillStyle = color
        c.font = '600 84px system-ui, sans-serif'
        lines.forEach((line, i) => c.fillText(line, w / 2, 200 + i * 92))
      }
      c.font = '600 60px system-ui, sans-serif'
      if (s.left) {
        plate(c, 20, 210, 260, 100, s.level)
        c.fillStyle = color
        c.fillText(s.left, 150, 260)
      }
      if (s.right) {
        plate(c, w - 280, 210, 260, 100, s.level)
        c.fillStyle = color
        c.fillText(s.right, w - 150, 260)
      }
      if (s.foot) {
        c.font = '48px system-ui, sans-serif'
        plate(c, 40, h - 110, w - 80, 80, 0)
        c.fillStyle = COLORS[0]
        c.fillText(s.foot, w / 2, h - 70, w - 120)
      }
    }
    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.canvas)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  }

  /** Draws the panel for each view of the frame. */
  draw(pose: XRViewerPose, layer: XRWebGLLayer): void {
    if (this.empty) return
    const gl = this.gl
    gl.useProgram(this.program)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA) // the texture is premultiplied
    gl.disable(gl.DEPTH_TEST)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.uniform1i(gl.getUniformLocation(this.program, 'tex'), 0)
    const loc = gl.getAttribLocation(this.program, 'pos')
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    const model = multiply(pose.transform.matrix, MODEL) // head-locked
    for (const view of pose.views) {
      const vp = layer.getViewport(view)
      if (!vp) continue
      gl.viewport(vp.x, vp.y, vp.width, vp.height)
      const mvp = multiply(view.projectionMatrix, multiply(view.transform.inverse.matrix, model))
      gl.uniformMatrix4fv(gl.getUniformLocation(this.program, 'mvp'), false, mvp)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
    gl.disableVertexAttribArray(loc)
  }
}

function plate(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, level: number): void {
  c.fillStyle = 'rgba(10, 14, 22, 0.72)'
  c.strokeStyle = level === 2 ? 'rgba(255, 75, 60, 0.9)' : level === 1 ? 'rgba(255, 191, 60, 0.7)' : 'rgba(232, 240, 255, 0.25)'
  c.lineWidth = 6
  c.beginPath()
  c.roundRect(x, y, w, h, 28)
  c.fill()
  c.stroke()
}
