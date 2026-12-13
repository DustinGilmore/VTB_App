function setClassFlag(el, cls, active) {
  if (!el) return;
  var cur = el.getAttribute("class") || "";
  var parts = cur.split(" ");
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] && parts[i] !== cls) out.push(parts[i]);
  }
  if (active) out.push(cls);
  el.setAttribute("class", out.join(" "));
}

var VTB_MODES = [
  { id: 0, name: "EASYGO", kw: 10.0, phase: 220, rpm: 3500 },
  { id: 1, name: "ECO",    kw: 22.0, phase: 360, rpm: 5200 },
  { id: 2, name: "SPORT",  kw: 38.0, phase: 520, rpm: 7200 },
  { id: 3, name: "RACE",   kw: 56.0, phase: 680, rpm: 8600 },
  { id: 4, name: "BOOST",  kw: 76.0, phase: 800, rpm: 9800 }
];

var REGEN_LABELS = ["REG 0 • Off", "REG 1 • Light", "REG 2 • Medium", "REG 3 • Strong"];

var state = {
  mode: 4,
  regen: 1,
  leftTurn: false,
  rightTurn: false,
  hiBeam: false,
  speedUnit: "MPH",
  tempUnit: "F",
  speedSource: "AUTO",
  demoMode: false,
  demoThrottle: 0,
  bleConnected: false,
  volts: null,
  kw: 0,
  phase: 0,
  rpm: 0,
  gpsMph: null,
  ctrlTempF: 94,
  motTempF: 112,
  tripMiles: 0,
  frontT: 13,
  rearT: 54,
  tireOd: 25.5,
  primaryRatio: 2.38
};

var camStream = null;
var facingMode = "environment";
var isMirrored = false;
var showGuides = false;
var bleDevice = null;
var bleTxChar = null;
var lastCoords = null;

function logDiag(msg) {
  var el = document.getElementById("diagLog");
  if (el) el.textContent = msg;
  var cm = document.getElementById("camMsg");
  if (cm) cm.textContent = msg;
}

function toggleTurn(side) {
  if (side === "left") {
    state.leftTurn = !state.leftTurn;
    if (state.leftTurn) state.rightTurn = false;
  } else {
    state.rightTurn = !state.rightTurn;
    if (state.rightTurn) state.leftTurn = false;
  }
  setClassFlag(document.getElementById("leftTurnBtn"), "turn-active", state.leftTurn);
  setClassFlag(document.getElementById("rightTurnBtn"), "turn-active", state.rightTurn);
  logDiag("Turn: " + (state.leftTurn ? "LEFT" : (state.rightTurn ? "RIGHT" : "OFF")));
  sendBleStr('{"left":' + (state.leftTurn ? 1 : 0) + ',"right":' + (state.rightTurn ? 1 : 0) + '}\n');
}

function toggleHiBeam() {
  state.hiBeam = !state.hiBeam;
  setClassFlag(document.getElementById("hiBeamBtn"), "hibeam-active", state.hiBeam);
  logDiag("Hi-Beam: " + (state.hiBeam ? "ON" : "OFF"));
  sendBleStr('{"hibeam":' + (state.hiBeam ? 1 : 0) + '}\n');
}

function openDrawer() {
  setClassFlag(document.getElementById("drawerBackdrop"), "hidden", false);
}

function closeDrawer() {
  setClassFlag(document.getElementById("drawerBackdrop"), "hidden", true);
}

function setMode(idx, sendBle) {
  state.mode = idx;
  var m = VTB_MODES[idx];
  for (var i = 0; i < 5; i++) {
    setClassFlag(document.getElementById("mBtn" + i), "active", i === idx);
  }
  document.getElementById("modeSpecLbl").textContent = m.kw.toFixed(1) + " kW / " + m.phase + "A Phase";
  document.getElementById("hudModePill").textContent = m.name + " • " + m.kw.toFixed(0) + "kW / " + m.phase + "A";
  logDiag("Mode: " + m.name);
  if (state.demoMode) updateDemoThrottle(state.demoThrottle);
  if (sendBle) {
    sendBleStr('{"mode":' + (idx + 1) + '}\n');
  }
}

function cycleMode() {
  setMode((state.mode + 1) % 5, true);
}

function setRegen(lvl, sendBle) {
  state.regen = lvl;
  for (var i = 0; i < 4; i++) {
    setClassFlag(document.getElementById("rBtn" + i), "active", i === lvl);
  }
  document.getElementById("regenDescLbl").textContent = REGEN_LABELS[lvl];
  document.getElementById("hudRegenPill").textContent = "REG " + lvl;
  logDiag("Regen: REG " + lvl);
  if (sendBle) {
    sendBleStr('{"regen":' + lvl + '}\n');
  }
}

function cycleRegen() {
  setRegen((state.regen + 1) % 4, true);
}

function toggleSpeedUnit() {
  state.speedUnit = state.speedUnit === "MPH" ? "KPH" : "MPH";
  document.getElementById("speedUnitLbl").textContent = state.speedUnit;
  document.getElementById("tripUnitLbl").textContent = state.speedUnit === "MPH" ? "MI" : "KM";
  renderHUD();
}

function toggleTempUnit() {
  state.tempUnit = state.tempUnit === "F" ? "C" : "F";
  document.getElementById("tempUnitToggle").textContent = "Unit: °" + state.tempUnit;
  renderHUD();
}

function resetTrip() {
  state.tripMiles = 0;
  renderHUD();
}

function setSpeedSource(src) {
  state.speedSource = src;
  setClassFlag(document.getElementById("srcAuto"), "active", src === "AUTO");
  setClassFlag(document.getElementById("srcVtb"), "active", src === "VTB");
  setClassFlag(document.getElementById("srcGps"), "active", src === "GPS");
  renderHUD();
}

function saveGearing() {
  state.frontT = parseFloat(document.getElementById("frontT").value) || 13;
  state.rearT = parseFloat(document.getElementById("rearT").value) || 54;
  state.tireOd = parseFloat(document.getElementById("tireOd").value) || 25.5;
  renderHUD();
}

function rpmToMph(rpm) {
  var reduction = state.primaryRatio * (state.rearT / state.frontT);
  var wheelRpm = rpm / reduction;
  return (wheelRpm * Math.PI * state.tireOd * 60) / 63360;
}

function toggleDemo() {
  state.demoMode = !state.demoMode;
  document.getElementById("demoBtn").textContent = "Demo Sim: " + (state.demoMode ? "ON" : "OFF");
  setClassFlag(document.getElementById("demoThrottleBox"), "hidden", !state.demoMode);
  if (state.demoMode) {
    updateDemoThrottle(state.demoThrottle || 35);
    document.getElementById("demoSlider").value = state.demoThrottle;
  } else if (!state.bleConnected) {
    state.volts = null;
    state.kw = 0;
    state.phase = 0;
    state.rpm = 0;
    renderHUD();
  }
}

function updateDemoThrottle(val) {
  state.demoThrottle = Number(val);
  document.getElementById("demoThrottlePct").textContent = state.demoThrottle + "%";
  var m = VTB_MODES[state.mode];
  var r = state.demoThrottle / 100;
  state.kw = parseFloat((m.kw * Math.pow(r, 1.15)).toFixed(1));
  state.phase = Math.round(m.phase * r);
  state.rpm = Math.round(m.rpm * Math.pow(r, 0.9));
  state.volts = parseFloat((103.6 - (state.kw / 76.0) * 9.0).toFixed(1));
  renderHUD();
}

function renderHUD() {
  if (state.volts === null) {
    document.getElementById("battPctVal").textContent = "--%";
    document.getElementById("battVoltSub").textContent = "96V 26S";
    document.getElementById("battBarFill").style.width = "0%";
  } else {
    var pct = Math.max(0, Math.min(100, Math.round(((state.volts - 78.0) / 31.2) * 100)));
    document.getElementById("battPctVal").textContent = pct + "%";
    document.getElementById("battVoltSub").textContent = state.volts.toFixed(1) + "V";
    var bar = document.getElementById("battBarFill");
    bar.style.width = pct + "%";
    bar.style.background = pct > 35 ? "#10b981" : (pct > 15 ? "#f59e0b" : "#ef4444");
  }

  var mph = 0;
  var vtbMph = rpmToMph(state.rpm);
  if (state.speedSource === "VTB") mph = vtbMph;
  else if (state.speedSource === "GPS") mph = state.gpsMph || 0;
  else mph = (state.bleConnected || state.demoMode) ? vtbMph : (state.gpsMph || 0);

  var dispSpeed = state.speedUnit === "MPH" ? Math.round(mph) : Math.round(mph * 1.60934);
  document.getElementById("speedVal").textContent = dispSpeed;

  var dispTrip = state.speedUnit === "MPH" ? state.tripMiles : state.tripMiles * 1.60934;
  document.getElementById("tripVal").textContent = dispTrip.toFixed(1);

  document.getElementById("telKw").textContent = state.kw.toFixed(1) + " kW";
  document.getElementById("telPhase").textContent = state.phase + " A";
  var cT = state.tempUnit === "F" ? Math.round(state.ctrlTempF) : Math.round((state.ctrlTempF - 32) * 5 / 9);
  var mT = state.tempUnit === "F" ? Math.round(state.motTempF) : Math.round((state.motTempF - 32) * 5 / 9);
  document.getElementById("telCtrlTemp").textContent = cT + "°" + state.tempUnit;
  document.getElementById("telMotTemp").textContent = mT + "°" + state.tempUnit;
}

function startCamera() {
  logDiag("Requesting camera...");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    logDiag("Camera API blocked. Check Settings > Bluefy > Camera.");
    return;
  }
  if (camStream) {
    try {
      var tracks = camStream.getTracks();
      for (var i = 0; i < tracks.length; i++) tracks[i].stop();
    } catch (e) {}
  }
  navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: facingMode } })
    .catch(function() { return navigator.mediaDevices.getUserMedia({ audio: false, video: true }); })
    .then(function(stream) {
      camStream = stream;
      var video = document.getElementById("camFeed");
      video.setAttribute("playsinline", "true");
      video.setAttribute("webkit-playsinline", "true");
      video.muted = true;
      video.srcObject = stream;
      var p = video.play();
      if (p && p.catch) p.catch(function() {});
      setClassFlag(document.getElementById("centerCamBox"), "hidden", true);
      logDiag("Camera live (" + facingMode + ")");
    })
    .catch(function(err) {
      logDiag("Camera error: " + (err.message || err.name));
    });
}

function flipCamera() {
  facingMode = facingMode === "environment" ? "user" : "environment";
  startCamera();
}

function toggleMirror() {
  isMirrored = !isMirrored;
  setClassFlag(document.getElementById("camFeed"), "mirrored", isMirrored);
  setClassFlag(document.getElementById("mirrorOptBtn"), "active", isMirrored);
}

function toggleGuides() {
  showGuides = !showGuides;
  setClassFlag(document.getElementById("guidesOverlay"), "hidden", !showGuides);
  setClassFlag(document.getElementById("guidesOptBtn"), "active", showGuides);
}

function connectVTB() {
  if (!navigator.bluetooth) {
    logDiag("navigator.bluetooth missing. Use Bluefy app.");
    return;
  }
  logDiag("Scanning for VTB-FOC...");
  var UART = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
  var FFE0 = 0xffe0;

  navigator.bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: [UART, FFE0]
  })
  .then(function(device) {
    bleDevice = device;
    logDiag("Connecting to " + (device.name || "VTB") + "...");
    return device.gatt.connect();
  })
  .then(function(server) {
    state.bleConnected = true;
    setClassFlag(document.getElementById("bleDot"), "connected", true);
    document.getElementById("bleStatusTxt").textContent = bleDevice.name || "VTB-FOC";
    document.getElementById("connectBtn").textContent = "Connected: " + (bleDevice.name || "VTB-FOC");
    return server.getPrimaryService(UART)
      .then(function(srv) {
        return srv.getCharacteristic("6e400002-b5a3-f393-e0a9-e50e24dcca9e")
          .then(function(tx) { bleTxChar = tx; })
          .then(function() { return srv.getCharacteristic("6e400003-b5a3-f393-e0a9-e50e24dcca9e"); });
      })
      .catch(function() {
        return server.getPrimaryService(FFE0)
          .then(function(srv) { return srv.getCharacteristic(0xffe1); })
          .then(function(ch) { bleTxChar = ch; return ch; });
      });
  })
  .then(function(rxChar) {
    rxChar.addEventListener("characteristicvaluechanged", onBleData);
    return rxChar.startNotifications();
  })
  .then(function() { logDiag("Live VTB-FOC notifications active!"); })
  .catch(function(err) { logDiag("BLE: " + (err.message || err)); });
}

function onBleData(ev) {
  try {
    var view = ev.target.value;
    var text = "";
    for (var i = 0; i < view.byteLength; i++) {
      text += String.fromCharCode(view.getUint8(i));
    }
    text = text.trim();
    if (text.charAt(0) === "{") {
      var d = JSON.parse(text);
      if (typeof d.v === "number") state.volts = d.v;
      if (typeof d.kw === "number") state.kw = d.kw;
      if (typeof d.phase === "number") state.phase = d.phase;
      if (typeof d.rpm === "number") state.rpm = d.rpm;
      if (typeof d.ctemp === "number") state.ctrlTempF = d.ctemp;
      if (typeof d.mtemp === "number") state.motTempF = d.mtemp;
      if (typeof d.mode === "number") setMode(d.mode >= 1 && d.mode <= 5 ? d.mode - 1 : d.mode, false);
      if (typeof d.regen === "number") setRegen(d.regen, false);
      renderHUD();
      return;
    }
    if (view.byteLength >= 4) {
      var b0 = view.getUint8(0);
      var b2 = view.getUint8(2);
      if ((b0 === 0xAA || b0 === 0x55) && b2 <= 4) {
        setMode(b2, false);
      }
    }
  } catch (e) {}
}

function sendBleStr(str) {
  if (!bleTxChar) return;
  try {
    var buf = new ArrayBuffer(str.length);
    var arr = new DataView(buf);
    for (var i = 0; i < str.length; i++) {
      arr.setUint8(i, str.charCodeAt(i));
    }
    bleTxChar.writeValue(buf);
  } catch (e) {}
}

try {
  if ("geolocation" in navigator) {
    navigator.geolocation.watchPosition(
      function(pos) {
        var c = pos.coords;
        if (typeof c.speed === "number" && c.speed >= 0) state.gpsMph = c.speed * 2.23694;
        if (lastCoords) {
          var R = 3958.8;
          var dLat = (c.latitude - lastCoords.lat) * Math.PI / 180;
          var dLon = (c.longitude - lastCoords.lon) * Math.PI / 180;
          var a = Math.sin(dLat/2)*Math.sin(dLat/2) + Math.cos(lastCoords.lat*Math.PI/180)*Math.cos(c.latitude*Math.PI/180)*Math.sin(dLon/2)*Math.sin(dLon/2);
          var d = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          if (d > 0.002 && d < 0.5) state.tripMiles += d;
        }
        lastCoords = { lat: c.latitude, lon: c.longitude };
        renderHUD();
      },
      function() {},
      { enableHighAccuracy: true, maximumAge: 1000 }
    );
  }
} catch (e) {}

renderHUD();
logDiag("v20 JS Active • Tap START CAMERA or ⚙");
