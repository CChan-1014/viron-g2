package org.viron.sense

import android.app.Activity
import android.media.Image
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.os.Build
import android.view.Surface
import com.google.ar.core.Camera
import com.google.ar.core.Config
import com.google.ar.core.Frame
import com.google.ar.core.Session
import com.google.ar.core.TrackingFailureReason
import com.google.ar.core.TrackingState
import com.google.ar.core.exceptions.NotYetAvailableException
import com.google.ar.core.exceptions.UnavailableException
import java.nio.ByteOrder
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10

/**
 * Reads the depth image of ARCore (Depth API, `DepthMode.AUTOMATIC`) and
 * reports a `SenseFrame` 10 times a second. Android version of ARSensor.swift.
 *
 * ARCore needs a GL context for `Session.update()`, so the GLSurfaceView of the
 * camera preview drives the session. The frames are made on the GL thread.
 *
 * ARCore camera pose and ARKit camera transform use the same convention
 * (OpenGL camera: +X right and +Y up in the sensor image, looks along -Z;
 * gravity-aligned world, +Y up), so DepthAnalyzer works the same on both.
 */
class ArSensor(private val activity: Activity, private val view: GLSurfaceView) : GLSurfaceView.Renderer {
    /** Called on the GL thread for each frame, 10 times a second. */
    var onFrame: ((SenseFrame) -> Unit)? = null
    /** Called on the GL thread or the main thread. */
    var onStatus: ((String) -> Unit)? = null

    private val lock = Any()
    private var session: Session? = null
    @Volatile private var running = false
    private var textureSet = false
    private var viewWidth = 0
    private var viewHeight = 0
    private var geometryChanged = false

    private val background = BackgroundRenderer()
    private val analyzer = DepthAnalyzer()
    private val motion = MotionTracker()
    private val pose = FloatArray(16)
    private var depth = FloatArray(0)

    private var lastSentNs = 0L
    private var rateStartNs = 0L
    private var rateCount = 0
    private var rate: Double? = null
    private var lastStatus = ""
    private var framesWithoutDepth = 0

    init {
        view.preserveEGLContextOnPause = true
        view.setEGLContextClientVersion(2)
        view.setEGLConfigChooser(8, 8, 8, 8, 16, 0)
        view.setRenderer(this)
        view.renderMode = GLSurfaceView.RENDERMODE_CONTINUOUSLY
    }

    /**
     * Makes and starts the ARCore session. Main thread. Gives the reason if it
     * cannot start, or null. The camera permission and the ARCore install must
     * be done first (MainActivity).
     */
    fun start(): String? {
        synchronized(lock) {
            return startLocked()
        }
    }

    private fun startLocked(): String? {
        val s = session ?: try {
            Session(activity)
        } catch (e: UnavailableException) {
            return "ARCore is not available: ${e.javaClass.simpleName.removePrefix("Unavailable").removeSuffix("Exception")}"
        } catch (e: Exception) {
            return "ARCore error: ${e.message ?: e.javaClass.simpleName}"
        }
        if (!s.isDepthModeSupported(Config.DepthMode.AUTOMATIC)) {
            s.close()
            return "This phone has no ARCore depth (Depth API not supported). Viron Sense needs it."
        }
        val config = Config(s).apply {
            depthMode = Config.DepthMode.AUTOMATIC
            focusMode = Config.FocusMode.AUTO
            planeFindingMode = Config.PlaneFindingMode.DISABLED   // the analyzer finds the floor itself
            lightEstimationMode = Config.LightEstimationMode.DISABLED
            updateMode = Config.UpdateMode.LATEST_CAMERA_IMAGE
        }
        s.configure(config)
        session = s
        textureSet = false
        geometryChanged = true
        analyzer.resetFloor()
        motion.reset()
        rate = null
        rateCount = 0
        rateStartNs = 0
        lastSentNs = 0
        lastStatus = ""
        framesWithoutDepth = 0
        try {
            s.resume()
        } catch (e: Exception) {
            return "Camera not available: ${e.message ?: e.javaClass.simpleName}"
        }
        running = true
        onStatus?.invoke("Starting. Tilt the phone a little down, so that it sees the floor.")
        return null
    }

    /** Pauses the session. Main thread. */
    fun stop() {
        synchronized(lock) {
            running = false
            session?.pause()
        }
    }

    /** Frees the session. Main thread. */
    fun close() {
        synchronized(lock) {
            running = false
            session?.close()
            session = null
        }
    }

    fun relockFloor() {
        synchronized(lock) { analyzer.resetFloor() }
    }

    // GLSurfaceView.Renderer (GL thread)

    override fun onSurfaceCreated(gl: GL10?, config: EGLConfig?) {
        GLES20.glClearColor(0f, 0f, 0f, 1f)
        background.create()
        synchronized(lock) { textureSet = false }
    }

    override fun onSurfaceChanged(gl: GL10?, width: Int, height: Int) {
        GLES20.glViewport(0, 0, width, height)
        synchronized(lock) {
            viewWidth = width
            viewHeight = height
            geometryChanged = true
        }
    }

    override fun onDrawFrame(gl: GL10?) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT or GLES20.GL_DEPTH_BUFFER_BIT)
        var made: SenseFrame? = null
        synchronized(lock) {
            val s = session ?: return
            if (!running) return
            if (!textureSet) {
                s.setCameraTextureName(background.textureId)
                textureSet = true
            }
            if (geometryChanged && viewWidth > 0) {
                s.setDisplayGeometry(displayRotation(), viewWidth, viewHeight)
                geometryChanged = false
            }
            val frame = try {
                s.update()
            } catch (e: Exception) {
                status("Sensor error: ${e.message ?: e.javaClass.simpleName}")
                return
            }
            background.draw(frame)
            made = process(frame)
        }
        // Outside the lock: the consumer sends it to the feed and the alerts.
        made?.let { onFrame?.invoke(it) }
    }

    private fun displayRotation(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) activity.display?.rotation ?: Surface.ROTATION_0
        else @Suppress("DEPRECATION") activity.windowManager.defaultDisplay.rotation

    // Depth to zones (GL thread, in the lock)

    private fun process(frame: Frame): SenseFrame? {
        val camera = frame.camera
        val ts = frame.timestamp    // nanoseconds
        // The camera gives 30 frames a second. Use 10.
        if (ts == 0L || ts - lastSentNs < 95_000_000L) return null

        reportTracking(camera)
        var zones: Zones
        var track: String
        var moved: Double? = null
        if (camera.trackingState == TrackingState.TRACKING) {
            zones = try {
                frame.acquireDepthImage16Bits().use { image -> analyze(image, camera) }
            } catch (e: NotYetAvailableException) {
                // No depth yet (it needs some motion at the start). Send nothing,
                // like the iPhone with no depth data.
                framesWithoutDepth += 1
                if (framesWithoutDepth == 20) status("Waiting for depth: move the phone a little")
                return null
            }
            if (framesWithoutDepth >= 20) status("Running")
            framesWithoutDepth = 0
            track = if (zones.floorLocked) "normal" else "nofloor"
            // How far the phone moved over the ground: tells if the wearer walks.
            val p = camera.pose
            moved = motion.feed(p.tx().toDouble(), p.tz().toDouble(), ts / 1e9)
        } else {
            // Without tracking there is no pose and no depth.
            zones = Zones(floorLocked = analyzer.floorY != null)
            track = "limited"
            motion.reset()
        }
        lastSentNs = ts

        // Frame rate, measured over one second.
        rateCount += 1
        if (ts - rateStartNs >= 1_000_000_000L) {
            if (rateStartNs > 0) rate = rateCount / ((ts - rateStartNs) / 1e9)
            rateStartNs = ts
            rateCount = 0
        }

        return SenseFrame(
            t = System.currentTimeMillis(),
            range = analyzer.settings.maxRange.toDouble(),
            ahead = SenseFrame.metres(zones.ahead),
            left = SenseFrame.metres(zones.left),
            right = SenseFrame.metres(zones.right),
            drop = SenseFrame.metres(zones.drop),
            step = SenseFrame.metres(zones.step),
            fps = rate?.let { Math.round(it * 10) / 10.0 },
            track = track,
            moved = moved?.let { Math.round(it * 100) / 100.0 },
        )
    }

    /** DEPTH16: one unsigned 16-bit value per pixel, in millimetres. 0 = no value. */
    private fun analyze(image: Image, camera: Camera): Zones {
        val width = image.width
        val height = image.height
        val plane = image.planes[0]
        val buffer = plane.buffer.order(ByteOrder.LITTLE_ENDIAN)
        val rowStride = plane.rowStride
        val pixelStride = plane.pixelStride
        if (depth.size != width * height) depth = FloatArray(width * height)
        for (y in 0 until height) {
            val row = y * rowStride
            val out = y * width
            for (x in 0 until width) {
                val mm = buffer.getShort(row + x * pixelStride).toInt() and 0xFFFF
                depth[out + x] = mm * 0.001f
            }
        }

        // The intrinsics are for the GPU texture. Scale them to the depth
        // image, which is smaller (for example 160 x 120), as the ARCore raw
        // depth sample does.
        val k = camera.textureIntrinsics
        val focal = k.focalLength
        val centre = k.principalPoint
        val size = k.imageDimensions
        val sx = width.toFloat() / size[0]
        val sy = height.toFloat() / size[1]
        camera.pose.toMatrix(pose, 0)

        return analyzer.analyze(
            DepthInput(
                depth = depth, width = width, height = height, rowStride = width,
                fx = focal[0] * sx, fy = focal[1] * sy, cx = centre[0] * sx, cy = centre[1] * sy,
                cameraToWorld = pose,
            )
        )
    }

    private fun reportTracking(camera: Camera) {
        when (camera.trackingState) {
            TrackingState.TRACKING -> if (lastStatus.startsWith("Tracking") || lastStatus.startsWith("Starting")) status("Running")
            TrackingState.PAUSED -> status(
                when (camera.trackingFailureReason) {
                    TrackingFailureReason.NONE -> "Starting: move the phone a little"
                    TrackingFailureReason.INSUFFICIENT_LIGHT -> "Tracking limited: too dark"
                    TrackingFailureReason.EXCESSIVE_MOTION -> "Tracking limited: too much motion"
                    TrackingFailureReason.INSUFFICIENT_FEATURES -> "Tracking limited: too plain"
                    TrackingFailureReason.CAMERA_UNAVAILABLE -> "Tracking limited: camera in use by another app"
                    else -> "Tracking limited"
                }
            )
            else -> status("Tracking stopped")
        }
    }

    private fun status(text: String) {
        if (text == lastStatus) return
        lastStatus = text
        onStatus?.invoke(text)
    }
}
