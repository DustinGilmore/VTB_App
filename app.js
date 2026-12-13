/* VTB Pegasus HUD v29 - app.js
   Decoded 61-byte Ventus VTB-FOC frame parser (FF FF FF 01 ... AA BB CC DD):
   - Checksum: sum(bytes[0..55]) & 0xFF === bytes[56]
   - Bytes 10..11 (uint16 BE / 10): Live Pack Voltage (e.g. 0x0426 = 106.2 V)
   - Bytes 14..15 (uint16 BE / 10): Nominal Pack Voltage (0x03C0 = 96.0 V)
   - Bytes 16..17 (int16 BE / 10): Battery / Bus Current (A)
   - Bytes 18..19 (int16 BE / 10): Phase Current (A)
   - Bytes 20..21 (uint16 BE): Motor RPM
   - Bytes 44 (uint8): Active Ride Mode index
   - Bytes 48 (uint8): Controller Temp (°F, 0x56 = 86°F)
   - Bytes 50 (uint8): Motor Temp (°F, 0x54 = 84°F)
*/

(function () {
  "use strict";

  const RIDE_MODES = [
    { name: "EASYGO", kw: 10.0, phaseA: 220 },
    { name: "ECO", kw: 18.0, phaseA: 350 },
    { name: "SPORT", kw: 35.0, phaseA: 520 },
    { name: "RACE", kw: 55.0, phaseA: 680 },
    { name: "BOOST", kw: 76.0, phaseA: 800 }
  ];

  // Ventus VTB mode byte mapping (byte 44: 0x03 = EASYGO in your capture)
  const VTB_MODE_BYTE_MAP = {
    1: 1, // ECO
    2: 2, // SPORT
    3: 0, // EASYGO
    4: 3, // RACE
    5: 4  // BOOST
  };

  const PACK_26S_CURVE = [
    { v: 109.2, pct: 100 },
    { v: 106.6, pct: 90 },
    { v: 104.0, pct: 80 },
    { v: 101.4, pct: 70 },
    { v: 98.8, pct: 60 },
    { v: 96.2, pct: 50 },
    { v: 93.6, pct: 40 },
    { v: 91.0, pct: 30 },
    { v: 88.4, pct: 20 },
    { v: 85.8, pct: 10 },
    { v: 80.6, pct: 0 }
  ];

  const state = {
    modeIdx: 0,
    leftSignal: false,
    rightSignal: false,
    highBeam: false,
    activeView: "MAP",
    cameraStream: null,
    map: null,
    marker: null,
    routeLine: null,
    routeCoords: [],
    followGps: true,
    tripMiles: 0,
    maxMph: 0,
    lastPos: null,
    speedSource: "GPS",
    regenLevel: "OFF",
    gearRatio: 4.15,
    tireMm: 1980,
    voltage: 96.0,
    battPct: null,
    currentA: 0,
    powerKw: 0.0,
    rpm: 0,
    ctrlTempF: 94,
    motorTempF: 112,
    gpsMph: 0,
    bleDevice: null,
    bleServer: null,
    notifyChars: [],
    snifferPaused: false,
    packetCount: 0,
    recentFrames: []
  };

  const els = {};

  function cacheElements() {
    const ids = [
      "mapLayer", "cameraLayer", "cameraVideo", "cameraPlaceholder", "quickCamStartBtn",
      "leftSignalBtn", "highBeamBtn", "rightSignalBtn", "viewToggleBtn",
      "rideModeBtn", "bleQuickBtn", "bleDot", "bleLabel", "settingsBtn",
      "mapControls", "zoomInBtn", "zoomOutBtn", "recenterBtn",
      "speedValue", "speedUnitLabel", "modeLimitBadge", "regenBadge",
      "battPctText", "battVoltText", "battFillBar",
      "phaseAmpText", "powerKwText", "rpmText",
      "tempText", "tempStatusText",
      "gpsFixText", "tripDistText", "maxSpeedText",
      "settingsModal", "closeSettingsBtn", "bleConnStateText",
      "connectBleBtn", "disconnectBleBtn", "toggleCamBtn", "resetTripBtn",
      "snifferPauseBtn", "snifferClearBtn", "snifferCopyBtn",
      "bleSnifferLog", "pktCounterText",
      "speedSourceSelect", "regenToggleSelect", "sprocketRatioInput", "tireCircumferenceInput"
    ];
    ids.forEach(function (id) {
      els[id] = document.getElementById(id);
    });
  }

  function voltageTo26SPct(v) {
    if (!Number.isFinite(v) || v <= 0) return null;
    if (v >= PACK_26S_CURVE[0].v) return 100;
    const last = PACK_26S_CURVE[PACK_26S_CURVE.length - 1];
    if (v <= last.v) return 0;
    for (let i = 0; i < PACK_26S_CURVE.length - 1; i++) {
      const hi = PACK_26S_CURVE[i];
      const lo = PACK_26S_CURVE[i + 1];
      if (v <= hi.v && v >= lo.v) {
        const ratio = (v - lo.v) / (hi.v - lo.v);
        return Math.round(lo.pct + ratio * (hi.pct - lo.pct));
      }
    }
    return 50;
  }

  function renderMode() {
    const m = RIDE_MODES[state.modeIdx];
    els.rideModeBtn.textContent = m.name + " • " + m.kw + "kW";
    els.modeLimitBadge.textContent = "MODE: " + m.name + " • " + m.kw + "kW / " + m.phaseA + "A";
  }

  function renderTelemetry() {
    let displayMph = state.gpsMph;
    if (state.speedSource === "RPM") {
      const wheelRpm = state.rpm / Math.max(0.1, state.gearRatio);
      const metersPerMin = wheelRpm * (state.tireMm / 1000);
      displayMph = (metersPerMin * 60) / 1609.344;
      els.speedUnitLabel.textContent = "MPH • RPM";
    } else {
      els.speedUnitLabel.textContent = "MPH • GPS";
    }

    const roundedMph = Math.max(0, Math.round(displayMph));
    els.speedValue.textContent = String(roundedMph);
    if (roundedMph > state.maxMph) {
      state.maxMph = roundedMph;
      els.maxSpeedText.textContent = "MAX " + state.maxMph + " MPH";
    }

    els.battVoltText.textContent = state.voltage.toFixed(1) + " V";
    if (state.battPct !== null) {
      els.battPctText.textContent = state.battPct + "%";
      els.battFillBar.style.width = Math.max(0, Math.min(100, state.battPct)) + "%";
    } else {
      els.battPctText.textContent = "--%";
      els.battFillBar.style.width = "0%";
    }

    els.powerKwText.textContent = state.powerKw.toFixed(1) + " kW";
    els.phaseAmpText.textContent = Math.round(state.currentA) + " A";
    els.rpmText.textContent = Math.round(state.rpm) + " RPM";

    els.tempText.textContent = Math.round(state.ctrlTempF) + "° / " + Math.round(state.motorTempF) + "°";
    if (state.ctrlTempF > 175 || state.motorTempF > 230) {
      els.tempStatusText.textContent = "THERMAL WARN";
      els.tempStatusText.style.color = "#ff1744";
    } else {
      els.tempStatusText.textContent = "NOMINAL";
      els.tempStatusText.style.color = "#8b9bb4";
    }

    els.tripDistText.textContent = state.tripMiles.toFixed(2) + " mi";
  }

  /* ================= MAP & GPS ================= */
  function initMap() {
    if (typeof window.L === "undefined") {
      setTimeout(initMap, 600);
      return;
    }
    if (state.map) return;

    state.map = L.map("map", {
      zoomControl: false,
      attributionControl: false
    }).setView([38.2431, -93.3796], 15);

    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19
    }).addTo(state.map);

    const riderIcon = L.divIcon({
      className: "rider-dot",
      html: '<div style="width:16px;height:16px;border-radius:50%;background:#00e5ff;border:3px solid #fff;box-shadow:0 0 12px #00e5ff;"></div>',
      iconSize: [16, 16],
      iconAnchor: [8, 8]
    });

    state.marker = L.marker([38.2431, -93.3796], { icon: riderIcon }).addTo(state.map);
    state.routeLine = L.polyline([], { color: "#00e5ff", weight: 4, opacity: 0.85 }).addTo(state.map);

    state.map.on("dragstart", function () {
      state.followGps = false;
    });

    setTimeout(function () {
      if (state.map) state.map.invalidateSize();
    }, 250);
  }

  function haversineMiles(lat1, lon1, lat2, lon2) {
    const R = 3958.8;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
  }

  function startGps() {
    if (!("geolocation" in navigator)) {
      els.gpsFixText.textContent = "NO GPS";
      return;
    }
    navigator.geolocation.watchPosition(
      function (pos) {
        const latitude = pos.coords.latitude;
        const longitude = pos.coords.longitude;
        const speed = pos.coords.speed;
        els.gpsFixText.textContent = "GPS LOCK";
        els.gpsFixText.style.color = "#00e676";

        if (typeof speed === "number" && speed >= 0) {
          state.gpsMph = speed * 2.23694;
        }

        if (state.lastPos) {
          const delta = haversineMiles(state.lastPos.lat, state.lastPos.lng, latitude, longitude);
          if (delta > 0.001 && delta < 0.5) {
            state.tripMiles += delta;
          }
        }
        state.lastPos = { lat: latitude, lng: longitude };

        if (state.map && state.marker) {
          const latLng = [latitude, longitude];
          state.marker.setLatLng(latLng);
          state.routeCoords.push(latLng);
          state.routeLine.setLatLngs(state.routeCoords);
          if (state.followGps) {
            state.map.setView(latLng, state.map.getZoom());
          }
        }
        renderTelemetry();
      },
      function () {
        els.gpsFixText.textContent = "GPS ERR";
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
    );
  }

  /* ================= CAMERA ================= */
  async function toggleCamera() {
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach(function (t) { t.stop(); });
      state.cameraStream = null;
      els.cameraVideo.srcObject = null;
      els.cameraPlaceholder.style.display = "flex";
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false
      });
      state.cameraStream = stream;
      els.cameraVideo.srcObject = stream;
      els.cameraPlaceholder.style.display = "none";
    } catch (err) {
      alert("Camera permission denied or unavailable: " + err.message);
    }
  }

  function setView(viewName) {
    state.activeView = viewName;
    if (viewName === "CAM") {
      els.cameraLayer.classList.add("active");
      els.mapLayer.style.display = "none";
      els.mapControls.classList.add("hidden");
      if (!state.cameraStream) toggleCamera();
    } else {
      els.cameraLayer.classList.remove("active");
      els.mapLayer.style.display = "block";
      els.mapControls.classList.remove("hidden");
      if (state.map) {
        setTimeout(function () { state.map.invalidateSize(); }, 120);
      }
    }
  }

  /* ================= BLE & LIVE PACKET SNIFFER ================= */
  function formatBytes(uint8) {
    const hexParts = [];
    let ascii = "";
    for (let i = 0; i < uint8.length; i++) {
      const b = uint8[i];
      hexParts.push(b.toString(16).toUpperCase().padStart(2, "0"));
      ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : ".";
    }
    return { hex: hexParts.join(" "), ascii: ascii };
  }

  function logBlePacket(uuidShort, uint8) {
    state.packetCount += 1;
    els.pktCounterText.textContent = state.packetCount + " frames";

    const now = new Date();
    const ts =
      String(now.getHours()).padStart(2, "0") + ":" +
      String(now.getMinutes()).padStart(2, "0") + ":" +
      String(now.getSeconds()).padStart(2, "0") + "." +
      String(now.getMilliseconds()).padStart(3, "0");
    const formatted = formatBytes(uint8);

    const record = "[" + ts + "] (" + uuidShort + " | " + uint8.length + "B)\nHEX: " + formatted.hex + "\nASC: " + formatted.ascii;
    state.recentFrames.push(record);
    if (state.recentFrames.length > 40) state.recentFrames.shift();

    if (state.snifferPaused) return;

    if (state.packetCount === 1) {
      els.bleSnifferLog.innerHTML = "";
    }

    const row = document.createElement("div");
    row.className = "pkt-line";
    row.innerHTML =
      '<div class="pkt-meta">[' + ts + '] ' + uuidShort + ' (' + uint8.length + ' bytes)</div>' +
      '<div class="pkt-hex">HEX: ' + formatted.hex + '</div>' +
      '<div class="pkt-ascii">ASC: ' + formatted.ascii + '</div>';

    els.bleSnifferLog.appendChild(row);
    while (els.bleSnifferLog.children.length > 50) {
      els.bleSnifferLog.removeChild(els.bleSnifferLog.firstChild);
    }
    els.bleSnifferLog.scrollTop = els.bleSnifferLog.scrollHeight;
  }

  function parseVentus61Frame(bytes, dataView) {
    // Header: FF FF FF 01, Footer: AA BB CC DD (61 bytes total)
    if (
      bytes.length < 61 ||
      bytes[0] !== 0xff ||
      bytes[1] !== 0xff ||
      bytes[2] !== 0xff ||
      bytes[57] !== 0xaa ||
      bytes[58] !== 0xbb ||
      bytes[59] !== 0xcc ||
      bytes[60] !== 0xdd
    ) {
      return false;
    }

    // Verify checksum: sum(bytes[0..55]) & 0xFF === bytes[56]
    let sum = 0;
    for (let i = 0; i < 56; i++) {
      sum = (sum + bytes[i]) & 0xff;
    }
    if (sum !== bytes[56]) {
      return false;
    }

    // 1. Live Pack Voltage at bytes 10..11 (Big-Endian uint16 / 10.0) -> e.g. 0x0426 = 106.2 V
    const liveVolt = dataView.getUint16(10, false) / 10.0;
    if (liveVolt > 40.0 && liveVolt < 130.0) {
      state.voltage = liveVolt;
      state.battPct = voltageTo26SPct(liveVolt);
    }

    // 2. Bus / Battery Current at bytes 16..17 (Big-Endian int16 / 10.0)
    //    Phase Current at bytes 18..19 (Big-Endian int16 / 10.0)
    const busAmps = dataView.getInt16(16, false) / 10.0;
    const phaseAmps = dataView.getInt16(18, false) / 10.0;
    state.currentA = Math.abs(phaseAmps) > 0 ? phaseAmps : busAmps;

    // 3. Electrical Output Power (kW = Pack Voltage * Bus Current / 1000)
    state.powerKw = Math.max(0, (state.voltage * Math.abs(busAmps)) / 1000.0);

    // 4. Motor RPM / ERPM at bytes 20..21 (Big-Endian uint16)
    state.rpm = dataView.getUint16(20, false);

    // 5. Ride Mode sync at byte 44
    const modeCode = bytes[44];
    if (VTB_MODE_BYTE_MAP[modeCode] !== undefined && VTB_MODE_BYTE_MAP[modeCode] !== state.modeIdx) {
      state.modeIdx = VTB_MODE_BYTE_MAP[modeCode];
      renderMode();
    }

    // 6. Controller Temp (°F) at byte 48 (0x56 = 86°F) & Motor Temp (°F) at byte 50 (0x54 = 84°F)
    const ctrlF = bytes[48];
    const motorF = bytes[50];
    if (ctrlF > 0 && ctrlF < 250) state.ctrlTempF = ctrlF;
    if (motorF > 0 && motorF < 250) state.motorTempF = motorF;

    renderTelemetry();
    return true;
  }

  function onBleData(uuidShort, dataView) {
    const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
    logBlePacket(uuidShort, bytes);

    // Primary: Ventus VTB-FOC 61-byte telemetry frame
    if (parseVentus61Frame(bytes, dataView)) {
      return;
    }

    // Fallback: UTF-8 JSON / ASCII text frames
    try {
      const text = new TextDecoder().decode(bytes).trim();
      if (text.startsWith("{") && text.endsWith("}")) {
        const obj = JSON.parse(text);
        if (typeof obj.v === "number" || typeof obj.voltage === "number") {
          state.voltage = obj.v !== undefined ? obj.v : obj.voltage;
          state.battPct = voltageTo26SPct(state.voltage);
        }
        if (typeof obj.a === "number" || typeof obj.current === "number") {
          state.currentA = obj.a !== undefined ? obj.a : obj.current;
        }
        if (typeof obj.kw === "number" || typeof obj.power === "number") {
          state.powerKw = obj.kw !== undefined ? obj.kw : obj.power;
        } else if (state.voltage && state.currentA) {
          state.powerKw = (state.voltage * state.currentA) / 1000;
        }
        if (typeof obj.rpm === "number") state.rpm = obj.rpm;
        if (typeof obj.ctrlTemp === "number") state.ctrlTempF = obj.ctrlTemp;
        if (typeof obj.motorTemp === "number") state.motorTempF = obj.motorTemp;
        if (typeof obj.mode === "string") {
          const foundIdx = RIDE_MODES.findIndex(function (m) { return m.name === obj.mode.toUpperCase(); });
          if (foundIdx >= 0) {
            state.modeIdx = foundIdx;
            renderMode();
          }
        }
        renderTelemetry();
        return;
      }

      const upper = text.toUpperCase();
      for (let i = 0; i < RIDE_MODES.length; i++) {
        if (upper.indexOf(RIDE_MODES[i].name) !== -1) {
          state.modeIdx = i;
          renderMode();
          break;
        }
      }
    } catch (_) {}
  }

  function updateBleStatus(connected, labelText) {
    if (connected) {
      els.bleDot.classList.add("connected");
      els.bleLabel.textContent = labelText || "LIVE";
      els.bleConnStateText.textContent = labelText || "Connected";
      els.bleConnStateText.style.color = "#00e676";
    } else {
      els.bleDot.classList.remove("connected");
      els.bleLabel.textContent = "VTB-FOC";
      els.bleConnStateText.textContent = "Disconnected";
      els.bleConnStateText.style.color = "#8b9bb4";
    }
  }

  async function connectVtbBle() {
    if (!navigator.bluetooth) {
      alert("Web Bluetooth is not available. Please open this page in the Bluefy browser on iOS.");
      return;
    }
    try {
      updateBleStatus(false, "Scanning...");
      const device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: [
          "0000ffe0-0000-1000-8000-00805f9b34fb",
          "0000fff0-0000-1000-8000-00805f9b34fb",
          "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
          "49535343-fe7d-4ae5-8fa9-9fafd205e455"
        ]
      });

      state.bleDevice = device;
      device.addEventListener("gattserverdisconnected", function () {
        updateBleStatus(false, "Disconnected");
      });

      const server = await device.gatt.connect();
      state.bleServer = server;
      const services = await server.getPrimaryServices();
      state.notifyChars = [];

      for (const service of services) {
        const chars = await service.getCharacteristics();
        for (const ch of chars) {
          if (ch.properties.notify || ch.properties.indicate) {
            await ch.startNotifications();
            const shortUuid = ch.uuid.slice(4, 8).toUpperCase();
            ch.addEventListener("characteristicvaluechanged", function (e) {
              onBleData(shortUuid, e.target.value);
            });
            state.notifyChars.push(ch);
          }
        }
      }

      const devName = device.name || "VTB-FOC";
      updateBleStatus(true, devName + " (" + state.notifyChars.length + ")");
    } catch (err) {
      updateBleStatus(false, "VTB-FOC");
      if (err && err.name !== "NotFoundError") {
        alert("BLE Error: " + err.message);
      }
    }
  }

  function disconnectVtbBle() {
    if (state.bleDevice && state.bleDevice.gatt && state.bleDevice.gatt.connected) {
      state.bleDevice.gatt.disconnect();
    }
    updateBleStatus(false, "Disconnected");
  }

  /* ================= UI BINDINGS ================= */
  function bindEvents() {
    els.leftSignalBtn.addEventListener("click", function () {
      state.leftSignal = !state.leftSignal;
      els.leftSignalBtn.classList.toggle("active-signal", state.leftSignal);
    });

    els.rightSignalBtn.addEventListener("click", function () {
      state.rightSignal = !state.rightSignal;
      els.rightSignalBtn.classList.toggle("active-signal", state.rightSignal);
    });

    els.highBeamBtn.addEventListener("click", function () {
      state.highBeam = !state.highBeam;
      els.highBeamBtn.classList.toggle("active-beam", state.highBeam);
    });

    els.viewToggleBtn.addEventListener("click", function () {
      setView(state.activeView === "MAP" ? "CAM" : "MAP");
    });

    els.quickCamStartBtn.addEventListener("click", toggleCamera);
    els.toggleCamBtn.addEventListener("click", toggleCamera);

    els.zoomInBtn.addEventListener("click", function () {
      if (state.map) state.map.zoomIn();
    });
    els.zoomOutBtn.addEventListener("click", function () {
      if (state.map) state.map.zoomOut();
    });
    els.recenterBtn.addEventListener("click", function () {
      state.followGps = true;
      if (state.map && state.lastPos) {
        state.map.setView([state.lastPos.lat, state.lastPos.lng], 16);
      }
    });

    els.rideModeBtn.addEventListener("click", function () {
      state.modeIdx = (state.modeIdx + 1) % RIDE_MODES.length;
      renderMode();
    });

    els.bleQuickBtn.addEventListener("click", function () {
      if (state.bleDevice && state.bleDevice.gatt && state.bleDevice.gatt.connected) {
        els.settingsModal.classList.add("open");
      } else {
        connectVtbBle();
      }
    });
    els.connectBleBtn.addEventListener("click", connectVtbBle);
    els.disconnectBleBtn.addEventListener("click", disconnectVtbBle);

    els.settingsBtn.addEventListener("click", function () {
      els.settingsModal.classList.add("open");
    });
    els.closeSettingsBtn.addEventListener("click", function () {
      els.settingsModal.classList.remove("open");
    });

    els.resetTripBtn.addEventListener("click", function () {
      state.tripMiles = 0;
      state.maxMph = 0;
      state.routeCoords = [];
      if (state.routeLine) state.routeLine.setLatLngs([]);
      els.maxSpeedText.textContent = "MAX 0 MPH";
      renderTelemetry();
    });

    els.snifferPauseBtn.addEventListener("click", function () {
      state.snifferPaused = !state.snifferPaused;
      els.snifferPauseBtn.textContent = state.snifferPaused ? "Resume Stream" : "Pause Stream";
      els.snifferPauseBtn.classList.toggle("primary", state.snifferPaused);
    });

    els.snifferClearBtn.addEventListener("click", function () {
      state.packetCount = 0;
      state.recentFrames = [];
      els.pktCounterText.textContent = "0 frames";
      els.bleSnifferLog.textContent = "Log cleared. Waiting for packets...";
    });

    els.snifferCopyBtn.addEventListener("click", async function () {
      const dump = state.recentFrames.slice(-20).join("\n\n");
      if (!dump) return;
      try {
        await navigator.clipboard.writeText(dump);
        els.snifferCopyBtn.textContent = "Copied!";
        setTimeout(function () {
          els.snifferCopyBtn.textContent = "Copy Last 20 Frames";
        }, 1500);
      } catch (_) {
        alert("Select text in the log box to copy manually.");
      }
    });

    els.speedSourceSelect.addEventListener("change", function (e) {
      state.speedSource = e.target.value;
      renderTelemetry();
    });
    els.regenToggleSelect.addEventListener("change", function (e) {
      state.regenLevel = e.target.value;
      els.regenBadge.textContent = "REGEN: " + state.regenLevel;
    });
    els.sprocketRatioInput.addEventListener("change", function (e) {
      const val = parseFloat(e.target.value);
      if (val > 0) state.gearRatio = val;
    });
    els.tireCircumferenceInput.addEventListener("change", function (e) {
      const val = parseFloat(e.target.value);
      if (val > 100) state.tireMm = val;
    });
  }

  function boot() {
    cacheElements();
    bindEvents();
    renderMode();
    renderTelemetry();
    initMap();
    startGps();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
