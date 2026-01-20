import express from "express"           // Veebiserver
import http from "http"                 // HTTP serveri loomine Expressiga
import { Server } from "socket.io"      // Reaalajas suhtlus veebiga
import { SerialPort } from "serialport" // Arduino ühendamine

const arduino = new SerialPort({
  path: "COM7",
  baudRate: 9600
})

arduino.on("open", () => console.log("✅ Arduino connected"))

// Arduino poolt saadetud andmete lugemine
arduino.on("data", data => {
  const msg = data.toString().trim()
  if (msg === "F1_PED_REQUEST") {
    pedRequests[1] = true
    addLog("PED", "Pedestrian request queued (Foor 1)") // logime nuppu vajutuse
  }
})

const app = express()
const server = http.createServer(app)
const io = new Server(server)

app.use(express.json())
app.use(express.static("public"))

// Fooride kaugused (m) → admin saab muuta
let foorConfig = {
  1: { distance: 0 },
  2: { distance: 150 },
  3: { distance: 300 }
}

let serverSpeedKmh = 50
let cycleMs = 20000

// Logide salvestus
let logs = []

// Pedestrian nupu salvestus
let pedRequests = { 1: false }
let lastF1Phase = null
let forcedStates = {} // { foorinr: "STATE" }

// Logimise helper
function addLog(type, msg) {
  logs.push({ ts: new Date().toISOString(), type, msg })
  if (logs.length > 300) logs.shift() // max 300 logi
}

// Kiirus km/h → m/s
function kmhToMs(kmh) {
  return (kmh * 1000) / 3600
}

// Foori faaside kestused
function buildPhaseDurations() {
  return { red: 4000, ry: 1000, green: 10000, fg: 2000, yellow: 3000 }
}

// Offset arvutamine foori kauguse ja kiiruse põhjal
function computeOffset(foorinr) {
  const dist = foorConfig[foorinr]?.distance || 0
  const speedMs = kmhToMs(serverSpeedKmh)
  return speedMs ? Math.round((dist / speedMs) * 1000) % cycleMs : 0
}

// Payload veebile ja foorile sünkroonimiseks
function buildSyncPayload() {
  return {
    serverTs: Date.now(),
    cycleMs,
    phaseDur: buildPhaseDurations(),
    speedKmh: serverSpeedKmh,
    distances: foorConfig,
    offsets: {
      1: computeOffset(1),
      2: computeOffset(2),
      3: computeOffset(3)
    },
    forcedStates // saadab ka sundseisud
  }
}

// Foori faasi arvutamine antud hetkeks
function computePhase(foorinr, payload) {
  // Kui admin sundis faasi, siis võtame selle
  const forced = forcedStates[foorinr]
  if (forced && forced !== "NORMAL") return forced

  // Arvutame tsükli positsiooni offseti ja tsükli pikkuse põhjal
  const now = Date.now()
  const t = ((now + payload.offsets[foorinr]) % payload.cycleMs + payload.cycleMs) % payload.cycleMs
  const d = payload.phaseDur
  const phases = ["red", "ry", "green", "fg", "yellow"]
  const durations = [d.red, d.ry, d.green, d.fg, d.yellow]

  let acc = 0
  for (let i = 0; i < phases.length; i++) {
    if (t >= acc && t < acc + durations[i]) return phases[i]
    acc += durations[i]
  }
  return "red"
}

// ---------------- REALTIME TICK ----------------
// Käib iga 200ms, saadab faasi Arduino-le ja käsitleb ped-nuppu
setInterval(() => {
  if (!arduino.isOpen) return

  const payload = buildSyncPayload()
  const phase = computePhase(1, payload)

  // Pedestrian request → ainult punases faasis
  if (phase === "red" && pedRequests[1]) {
    arduino.write("F1_PED_GREEN\n") // saadame käsu Arduino-le
    pedRequests[1] = false
    addLog("PED", "Pedestrian green activated")
    io.emit("sync", buildSyncPayload()) // kohe sünkroonime veebile
  }

  // Auto faasid
  let cmd = "F1_RED"
  if (phase === "green") cmd = "F1_GREEN"
  else if (phase === "fg") cmd = "F1_FG"
  else if (phase === "yellow") cmd = "F1_YELLOW"
  else if (phase === "ry") cmd = "F1_RY"

  // Saatame Arduino-le ainult kui faas muutus
  if (phase !== lastF1Phase) {
    arduino.write(cmd + "\n")
    lastF1Phase = phase
  }

}, 200)

// ---------------- SOCKET.IO ----------------
io.on("connection", socket => {
  // kohe sünkroniseerime kliendi
  socket.emit("sync", buildSyncPayload())
})

// ---------------- API ----------------

// Logide vaatamine
app.get("/api/logs", (_, res) => res.json(logs))

// Kiiruse seadmine admini paneelilt
app.get("/api/setSpeed", (req, res) => {
  serverSpeedKmh = Number(req.query.kmh)
  addLog("ADMIN", `Speed set to ${serverSpeedKmh} km/h`)
  io.emit("sync", buildSyncPayload())
  res.json({ ok: true })
})

// Kauguste seadmine admini paneelilt
app.post("/api/setDistance", (req, res) => {
  const { foorinr, distance } = req.body
  foorConfig[foorinr] = { distance }
  addLog("ADMIN", `Foor ${foorinr} distance set to ${distance}m`)
  io.emit("sync", buildSyncPayload())
  res.json({ ok: true })
})

// Sundseisud admini paneelilt
app.post("/api/forceState", (req, res) => {
  const { foorinr, state } = req.body
  forcedStates[foorinr] = state === "NORMAL" ? null : state
  addLog("ADMIN", `Foor ${foorinr} forced state: ${state}`)
  io.emit("sync", buildSyncPayload())
  res.json({ ok: true })
})

// ---------------- START SERVER ----------------
server.listen(3000, () =>
  console.log("🚦 Server running → http://localhost:3000")
)
