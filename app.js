/* VTB Pegasus HUD v26 - app.js
   - Externalized JS for iOS Bluefy Web Bluetooth & Leaflet stability
   - Includes Live BLE Hex/ASCII Packet Sniffer for VTB-FOC telemetry mapping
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

  // 96V (26S Li-Ion) Voltage Curve Lookup (Resting/Nominal Pack Voltage -> %)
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
    activeView: "MAP", // "MAP" | "CAM"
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
    // Telemetry
    voltage: 96.0,
    battPct: null,
    currentA: 0,
    powerKw: 0.0,
    rpm: 0,
    ctrlTempF: 94,
    motorTempF: 112,
    gpsMph: 0,
    // BLE & Sniffer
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
    ids.forEach((id) => {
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
    els.rideModeBtn.textContent = `${m.name} • ${m.kw}kW`;
    els.modeLimitBadge.textContent = `MODE: ${m.name} • ${m.kw}kW / ${m.phaseA}A`;
  }

  function renderTelemetry() {
    // Speed calculation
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
      els.maxSpeedText.textContent = `MAX ${state.maxMph} MPH`;
    }

    // Battery
    els.battVoltText.textContent = `${state.voltage.toFixed(1)} V`;
    if (state.battPct !== null) {
      els.battPctText.textContent = `${state.battPct}%`;
      els.battFillBar.style.width = `${Math.max(0, Math.min(100, state.battPct))}%`;
    } else {
      els.battPctText.textContent = "--%";
      els.battFillBar.style.width = "0%";
    }

    // Power & Current
    els.powerKwText.textContent = `${state.powerKw.toFixed(1)} kW`;
    els.phaseAmpText.textContent = `${Math.round(state.currentA)} A`;
    els.rpmText.textContent = `${Math.round(state.rpm)} RPM`;

    // Temps
    els.tempText.textContent = `${Math.round(state.ctrlTempF)}° / ${Math.round(state.motorTempF)}°`;
    if (state.ctrlTempF > 175 || state.motorTempF > 230) {
      els.tempStatusText.textContent = "THERMAL WARN";
      els.tempStatusText.style.color = "#ff1744";
    } else {
      els.tempStatusText.textContent = "NOMINAL";
      els.tempStatusText.style.color = "#8b9bb4";
    }

    // Trip
    els.tripDistText.textContent = `${state.tripMiles.toFixed(2)} mi`;
  }

  /* ================= MAP & GPS ================= */
  function initMap() {
    if (typeof L === "undefined") return;
    state.map = L.map("map", {
      zoomControl: false,
      attributionControl: false
    }).setView([38.2431, -93.3796], 15);

    // Keyless Esri World Imagery + Dark Street Overlay fallback
    L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 19 }
    ).addTo(state.map);

    L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 19, opacity: 0.85 }
    ).addTo(state.map);

    const riderIcon = L.divIcon({
      className: "rider-dot",
      html: '<div style="width:16px;height:16px;border-radius:50%;background:#00e5ff;border:3px solid #fff;box-shadow:0 0 12px #00e5ff;"></div>',
      iconSize: [16, 16],
      iconAnchor: [8, 8]
    });

    state.marker = L.marker([38.2431, -93.3796], { icon: riderIcon }).addTo(state.map);
    state.routeLine = L.polyline([], { color: "#00e5ff", weight: 4, opacity: 0.85 }).addTo(state.map);

    state.map.on("dragstart", () => {
      state.followGps = false;
    });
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
      (pos) => {
        const { latitude, longitude, speed } = pos.coords;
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
      () => {
        els.gpsFixText.textContent = "GPS ERR";
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
    );
  }

  /* ================= CAMERA ================= */
  async function toggleCamera() {
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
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
        setTimeout(() => state.map.invalidateSize(), 120);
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
    return { hex: hexParts.join(" "), ascii };
  }

  function logBlePacket(uuidShort, uint8) {
    state.packetCount += 1;
    els.pktCounterText.textContent = `${state.packetCount} frames`;

    const now = new Date();
    const ts = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}.${String(now.getMilliseconds()).padStart(3, "0")}`;
    const { hex, ascii } = formatBytes(uint8);

    const record = `[${ts}] (${uuidShort} | ${uint8.length}B)
HEX: ${hex}
ASC: ${ascii}`;
    state.recentFrames.push(record);
    if (state.recentFrames.length > 40) state.recentFrames.shift();

    if (state.snifferPaused) return;

    if (state.packetCount === 1) {
      els.bleSnifferLog.innerHTML = "";
    }

    const row = document.createElement("div");
    row.className = "pkt-line";
    row.innerHTML =
      `<div class="pkt-meta">[${ts}] ${uuidShort} (${uint8.length} bytes)</div>` +
      `<div class="pkt-hex">HEX: ${hex}</div>` +
      `<div class="pkt-ascii">ASC: ${ascii}</div>`;

    els.bleSnifferLog.appendChild(row);
    while (els.bleSnifferLog.children.length > 50) {
      els.bleSnifferLog.removeChild(els.bleSnifferLog.firstChild);
    }
    els.bleSnifferLog.scrollTop = els.bleSnifferLog.scrollHeight;
  }

  function onBleData(uuidShort, dataView) {
    const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
    logBlePacket(uuidShort, bytes);

    // 1. Try UTF-8 JSON / Text frame
    try {
      const text = new TextDecoder().decode(bytes).trim();
      if (text.startsWith("{") && text.endsWith("}")) {
        const obj = JSON.parse(text);
        if (typeof obj.v === "number" || typeof obj.voltage === "number") {
          state.voltage = obj.v ?? obj.voltage;
          state.battPct = voltageTo26SPct(state.voltage);
        }
        if (typeof obj.a === "number" || typeof obj.current === "number") {
          state.currentA = obj.a ?? obj.current;
        }
        if (typeof obj.kw === "number" || typeof obj.power === "number") {
          state.powerKw = obj.kw ?? obj.power;
        } else if (state.voltage && state.currentA) {
          state.powerKw = (state.voltage * state.currentA) / 1000;
        }
        if (typeof obj.rpm === "number") state.rpm = obj.rpm;
        if (typeof obj.ctrlTemp === "number") state.ctrlTempF = obj.ctrlTemp;
        if (typeof obj.motorTemp === "number") state.motorTempF = obj.motorTemp;
        if (typeof obj.mode === "string") {
          const foundIdx = RIDE_MODES.findIndex((m) => m.name === obj.mode.toUpperCase());
          if (foundIdx >= 0) {
            state.modeIdx = foundIdx;
            renderMode();
          }
        }
        renderTelemetry();
        return;
      }

      // Catch ASCII ride mode strings
      const upper = text.toUpperCase();
      for (let i = 0; i < RIDE_MODES.length; i++) {
        if (upper.includes(RIDE_MODES[i].name)) {
          state.modeIdx = i;
          renderMode();
          break;
        }
      }
    } catch (_) {
      // Binary frame
    }

    // 2. Standard 0xAA / 0x55 header binary frame check
    if (bytes.length >= 12 && bytes[0] === 0xaa && bytes[1] === 0x55) {
      const vRaw = dataView.getUint16(4, true) / 10.0;
      const aRaw = dataView.getInt16(6, true) / 10.0;
      const rpmRaw = dataView.getUint16(8, true);
      if (vRaw > 40 && vRaw < 130) {
        state.voltage = vRaw;
        state.battPct = voltageTo26SPct(vRaw);
      }
      state.currentA = aRaw;
      state.powerKw = Math.max(0, (state.voltage * Math.abs(aRaw)) / 1000);
      state.rpm = rpmRaw;
      if (bytes.length >= 14) {
        state.ctrlTempF = Math.round((bytes[10] * 9) / 5 + 32);
        state.motorTempF = Math.round((bytes[11] * 9) / 5 + 32);
      }
      renderTelemetry();
    }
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
      device.addEventListener("gattserverdisconnected", () => {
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
            ch.addEventListener("characteristicvaluechanged", (e) => {
              onBleData(shortUuid, e.target.value);
            });
            state.notifyChars.push(ch);
          }
        }
      }

      const devName = device.name || "VTB-FOC";
      updateBleStatus(true, `${devName} (${state.notifyChars.length})`);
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
    // Turn signals & high beam
    els.leftSignalBtn.addEventListener("click", () => {
      state.leftSignal = !state.leftSignal;
      els.leftSignalBtn.classList.toggle("active-signal", state.leftSignal);
    });

    els.rightSignalBtn.addEventListener("click", () => {
      state.rightSignal = !state.rightSignal;
      els.rightSignalBtn.classList.toggle("active-signal", state.rightSignal);
    });

    els.highBeamBtn.addEventListener("click", () => {
      state.highBeam = !state.highBeam;
      els.highBeamBtn.classList.toggle("active-beam", state.highBeam);
    });

    // Map / Camera toggle
    els.viewToggleBtn.addEventListener("click", () => {
      setView(state.activeView === "MAP" ? "CAM" : "MAP");
    });

    els.quickCamStartBtn.addEventListener("click", toggleCamera);
    els.toggleCamBtn.addEventListener("click", toggleCamera);

    // Map zoom & recenter
    els.zoomInBtn.addEventListener("click", () => {
      if (state.map) state.map.zoomIn();
    });
    els.zoomOutBtn.addEventListener("click", () => {
      if (state.map) state.map.zoomOut();
    });
    els.recenterBtn.addEventListener("click", () => {
      state.followGps = true;
      if (state.map && state.lastPos) {
        state.map.setView([state.lastPos.lat, state.lastPos.lng], 16);
      }
    });

    // Ride mode cycle
    els.rideModeBtn.addEventListener("click", () => {
      state.modeIdx = (state.modeIdx + 1) % RIDE_MODES.length;
      renderMode();
    });

    // BLE buttons
    els.bleQuickBtn.addEventListener("click", () => {
      if (state.bleDevice && state.bleDevice.gatt && state.bleDevice.gatt.connected) {
        els.settingsModal.classList.add("open");
      } else {
        connectVtbBle();
      }
    });
    els.connectBleBtn.addEventListener("click", connectVtbBle);
    els.disconnectBleBtn.addEventListener("click", disconnectVtbBle);

    // Settings modal
    els.settingsBtn.addEventListener("click", () => {
      els.settingsModal.classList.add("open");
    });
    els.closeSettingsBtn.addEventListener("click", () => {
      els.settingsModal.classList.remove("open");
    });

    // Trip reset
    els.resetTripBtn.addEventListener("click", () => {
      state.tripMiles = 0;
      state.maxMph = 0;
      state.routeCoords = [];
      if (state.routeLine) state.routeLine.setLatLngs([]);
      els.maxSpeedText.textContent = "MAX 0 MPH";
      renderTelemetry();
    });

    // Sniffer controls
    els.snifferPauseBtn.addEventListener("click", () => {
      state.snifferPaused = !state.snifferPaused;
      els.snifferPauseBtn.textContent = state.snifferPaused ? "Resume Stream" : "Pause Stream";
      els.snifferPauseBtn.classList.toggle("primary", state.snifferPaused);
    });

    els.snifferClearBtn.addEventListener("click", () => {
      state.packetCount = 0;
      state.recentFrames = [];
      els.pktCounterText.textContent = "0 frames";
      els.bleSnifferLog.textContent = "Log cleared. Waiting for packets...";
    });

    els.snifferCopyBtn.addEventListener("click", async () => {
      const dump = state.recentFrames.slice(-20).join("

");
      if (!dump) return;
      try {
        await navigator.clipboard.writeText(dump);
        els.snifferCopyBtn.textContent = "Copied!";
        setTimeout(() => {
          els.snifferCopyBtn.textContent = "Copy Last 20 Frames";
        }, 1500);
      } catch (_) {
        alert("Select text in the log box to copy manually.");
      }
    });

    // Calibration inputs
    els.speedSourceSelect.addEventListener("change", (e) => {
      state.speedSource = e.target.value;
      renderTelemetry();
    });
    els.regenToggleSelect.addEventListener("change", (e) => {
      state.regenLevel = e.target.value;
      els.regenBadge.textContent = `REGEN: ${state.regenLevel}`;
    });
    els.sprocketRatioInput.addEventListener("change", (e) => {
      const val = parseFloat(e.target.value);
      if (val > 0) state.gearRatio = val;
    });
    els.tireCircumferenceInput.addEventListener("change", (e) => {
      const val = parseFloat(e.target.value);
      if (val > 100) state.tireMm = val;
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    cacheElements();
    bindEvents();
    renderMode();
    renderTelemetry();
    initMap();
    startGps();
  });
})();
