package org.viron.sense

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.opengl.GLSurfaceView
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.Spinner
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import com.google.ar.core.ArCoreApk
import com.google.ar.core.exceptions.UnavailableUserDeclinedInstallationException
import java.util.Locale

/**
 * The screen: camera preview, live distances, the address of the relay,
 * Start/Stop, and the settings for the alerts. Android version of ContentView.swift.
 */
class MainActivity : Activity(), SenseModel.Listener {
    private lateinit var model: SenseModel
    private lateinit var sensor: ArSensor
    private lateinit var preview: GLSurfaceView
    private lateinit var address: EditText
    private lateinit var startButton: Button
    private lateinit var statusView: TextView
    private lateinit var zonesView: TextView
    private lateinit var alertView: TextView
    private lateinit var glassesView: TextView
    private lateinit var routeView: TextView

    private var sensorStatus = "Stopped"
    private var linkText = ""
    private var fpsText = ""
    private var installRequested = false
    private var pendingStart = false        // start again after the ARCore install or the pause

    private val modes = listOf(
        HazardAlert.Mode.CRITICAL to "Critical hazards",
        HazardAlert.Mode.APPROACH to "Each approach",
        HazardAlert.Mode.ALWAYS to "All hazards",
    )

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        preview = findViewById(R.id.preview)
        address = findViewById(R.id.address)
        startButton = findViewById(R.id.start)
        statusView = findViewById(R.id.status)
        zonesView = findViewById(R.id.zones)
        alertView = findViewById(R.id.alert)
        glassesView = findViewById(R.id.glasses)
        routeView = findViewById(R.id.route)

        model = SenseModel(applicationContext)
        model.listener = this
        sensor = ArSensor(this, preview)
        sensor.onFrame = { model.publish(it) }
        sensor.onStatus = { text -> runOnUiThread { sensorStatus = text; showStatus() } }

        address.setText(model.host)
        startButton.setOnClickListener { if (model.running) stopAll() else begin() }

        findViewById<Switch>(R.id.vibration).apply {
            isChecked = model.hapticsOn
            setOnCheckedChangeListener { _, on -> model.hapticsOn = on }
        }
        findViewById<Switch>(R.id.sound).apply {
            isChecked = model.soundOn
            setOnCheckedChangeListener { _, on -> model.soundOn = on }
        }
        findViewById<Spinner>(R.id.mode).apply {
            adapter = ArrayAdapter(context, android.R.layout.simple_spinner_dropdown_item, modes.map { it.second })
            setSelection(modes.indexOfFirst { it.first == model.alertMode }.coerceAtLeast(0))
            onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                    model.alertMode = modes[position].first
                }
                override fun onNothingSelected(parent: AdapterView<*>?) {}
            }
        }
        findViewById<Button>(R.id.test).setOnClickListener {
            val text = model.testAlert()
            if (!model.running) alertView.text = "Test: $text"
        }
        showZones(null)
        showStatus()
    }

    override fun onResume() {
        super.onResume()
        preview.onResume()
        if (pendingStart) {
            pendingStart = false
            begin()
        }
    }

    override fun onPause() {
        // ARCore stops when the app is in the background. Start again on return.
        if (model.running) {
            stopAll()
            pendingStart = true
        }
        preview.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        sensor.close()
        model.release()
        super.onDestroy()
    }

    // Start and stop

    private fun begin() {
        model.host = address.text.toString().trim()
        if (FeedClient.feedUrl(model.host) == null) {
            sensorStatus = "Type the address of the computer first"
            showStatus()
            return
        }
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), CAMERA_REQUEST)
            return
        }
        try {
            when (ArCoreApk.getInstance().requestInstall(this, !installRequested)) {
                ArCoreApk.InstallStatus.INSTALL_REQUESTED -> {
                    // The Play Store opens. onResume starts again.
                    installRequested = true
                    pendingStart = true
                    return
                }
                else -> Unit
            }
        } catch (e: UnavailableUserDeclinedInstallationException) {
            sensorStatus = "Viron Sense needs Google Play Services for AR"
            showStatus()
            return
        } catch (e: Exception) {
            sensorStatus = "ARCore is not available: ${e.message ?: e.javaClass.simpleName}"
            showStatus()
            return
        }

        sensor.start()?.let { error ->
            sensorStatus = error
            showStatus()
            return
        }
        model.start()?.let { error ->
            sensor.stop()
            sensorStatus = error
            showStatus()
            return
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        startButton.text = "Stop"
        address.isEnabled = false
    }

    private fun stopAll() {
        sensor.stop()
        model.stop()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        startButton.text = "Start"
        address.isEnabled = true
        sensorStatus = "Stopped"
        linkText = ""
        fpsText = ""
        alertView.text = ""
        glassesView.text = ""
        showZones(null)
        showStatus()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != CAMERA_REQUEST) return
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            pendingStart = true     // onResume runs after the permission dialog
        } else {
            sensorStatus = "Viron Sense needs the camera for the depth image"
            showStatus()
        }
    }

    // SenseModel.Listener (main thread)

    override fun onFrame(frame: SenseFrame, alert: String) {
        fpsText = frame.fps?.let { String.format(Locale.US, "%.1f fps", it) } ?: ""
        showZones(frame)
        alertView.text = if (alert.isEmpty()) "" else "Alert: $alert"
        showStatus()
    }

    override fun onLink(up: Boolean, error: String) {
        linkText = if (up) "Link up" else if (error.isNotEmpty()) "Link down: $error" else "Link down"
        showStatus()
    }

    override fun onRoute(text: String) {
        routeView.text = text
    }

    override fun onGlasses(text: String) {
        glassesView.text = if (text.isEmpty()) "" else "Glasses: $text"
    }

    override fun onMessage(text: String) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show()
    }

    // Screen

    private fun showStatus() {
        statusView.text = listOf(sensorStatus, linkText, fpsText).filter { it.isNotEmpty() }.joinToString("   |   ")
    }

    private fun showZones(f: SenseFrame?) {
        fun m(v: Double?) = v?.let { String.format(Locale.US, "%.1f m", it) } ?: "-"
        zonesView.text = String.format(
            Locale.US, "Left %-6s Ahead %-6s Right %s\nDrop %-6s Step up %-6s %s",
            m(f?.left), m(f?.ahead), m(f?.right), m(f?.drop), m(f?.step),
            f?.let { "track ${it.track ?: "-"}, moved ${m(it.moved)}" } ?: "",
        )
    }

    private companion object {
        const val CAMERA_REQUEST = 1
    }
}
