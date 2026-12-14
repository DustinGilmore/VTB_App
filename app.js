(function () {
  "use strict";

  var state = {
    viewMode: "mode-split",
    camFacing: "environment",
    camStream: null,
    isRecording: false,
    mediaRecorder: null,
    recChunks: [],
    recStart: 0,
    demoTimer: null,
    bleCtrl: { device: null, server: null, writeChars: [], lastBytes: null },
    bleBms: { device: null, server: null, writeChars: [], lastBytes: null },
    txArmed: false,
    txLog: [],
    telem: {
      speed: 0,
      volts: 0,
      soc: null,
      bmsSoc: null,
      packAmps: 0,
      phaseAmps: 0,
      kw: 0,
      ctrlTemp: 72,
      motTemp: 72,
      pitch: 0,
      mode: "STANDBY",
      tripMi: 0,
      leftSig: false,
      rightSig: false,
      highBeam: false
    },
    cfg: {
      units: "mph",
      poles: 4,
      primary: 1.0,
      frontT: 13,
      rearT: 48,
      tireIn: 25.5,
      mapProvider: "esri-dark",
      mapKey: "",
      customXyz: ""
    },
    gps: {
      map: null,
      tileLayer: null,
      poly: null,
      marker: null,
      coords: [],
      paused: false,
      lastLatLng: null
    }
  };

  function $(id) {
    return document.getElementById(id);
  }

  function getMapEl() {
    return $("map") || $("leaflet-map");
  }

  function getCamEl() {
    return $("camera-video") || $("cam-video");
  }

  function logLine(msg) {
    var ts = new Date().toTimeString().split(" ")[0];
    var entry = "[" + ts + "] " + msg;
    state.txLog.push(entry);
    if (state.txLog.length > 150) {
      state.txLog.shift();
    }
    var box = $("hex-log");
    if (box) {
      box.textContent = state.txLog.join("\n");
      box.scrollTop = box.scrollHeight;
    }
  }

  function loadCfg() {
    try {
      var raw = localStorage.getItem("vtb_hud_cfg_v12");
      if (raw) {
        var parsed = JSON.parse(raw);
        for (var k in parsed) {
          if (parsed.hasOwnProperty(k)) {
            state.cfg[k] = parsed[k];
          }
        }
      }
      if (state.cfg.mapProvider === "dark") {
        state.cfg.mapProvider = "esri-dark";
      }
    } catch (e) {}
  }

  function saveCfg() {
    try {
      localStorage.setItem("vtb_hud_cfg_v12", JSON.stringify(state.cfg));
    } catch (e) {}
  }

  function syncInputs() {
    if ($("cfg-units")) $("cfg-units").value = state.cfg.units;
    if ($("cfg-poles")) $("cfg-poles").value = state.cfg.poles;
    if ($("cfg-primary")) $("cfg-primary").value = state.cfg.primary;
    if ($("cfg-front-t")) $("cfg-front-t").value = state.cfg.frontT;
    if ($("cfg-rear-t")) $("cfg-rear-t").value = state.cfg.rearT;
    if ($("cfg-tire-in")) $("cfg-tire-in").value = state.cfg.tireIn;
    if ($("cfg-map-style")) $("cfg-map-style").value = state.cfg.mapProvider;
    if ($("cfg-map-key")) $("cfg-map-key").value = state.cfg.mapKey;
    if ($("cfg-map-xyz")) $("cfg-map-xyz").value = state.cfg.customXyz;
    updateRatioBadge();
  }

  function updateRatioBadge() {
    var f = parseFloat(state.cfg.frontT) || 13;
    var r = parseFloat(state.cfg.rearT) || 48;
    var p = parseFloat(state.cfg.primary) || 1.0;
    var ratio = (r / f) * p;
    if ($("ratio-badge")) {
      $("ratio-badge").textContent = "Final Ratio: " + ratio.toFixed(2) + ":1";
    }
    return ratio;
  }

  function rpmToSpeed(rpm) {
    var ratio = updateRatioBadge();
    var wheelRpm = rpm / ratio;
    var circIn = Math.PI * (parseFloat(state.cfg.tireIn) || 25.5);
    var mph = (wheelRpm * circIn * 60) / 63360;
    return state.cfg.units === "kmh" ? mph * 1.60934 : mph;
  }

  function voltsToSoc26S(v) {
    if (v <= 78.0) return 0;
    if (v >= 109.2) return 100;
    if (v >= 106.2) return Math.round(92 + ((v - 106.2) / 3.0) * 8);
    return Math.max(0, Math.min(100, Math.round(((v - 78.0) / 30.65) * 100)));
  }

  function parseVtbPacket(bytes) {
    if (bytes.length < 57) return;
    var sum = 0;
    for (var i = 0; i < 56; i++) {
      sum = (sum + bytes[i]) & 0xff;
    }
    if (sum !== bytes[56]) return;

    var rawV = ((bytes[2] << 8) | bytes[3]) / 10.0;
    var rawPackA = ((bytes[16] << 8) | bytes[17]);
    if (rawPackA > 32767) rawPackA -= 65536;
    rawPackA = rawPackA / 10.0;
    if (Math.abs(rawPackA) < 0.8) rawPackA = 0;

    var rawPhaseA = ((bytes[18] << 8) | bytes[19]);
    if (rawPhaseA > 32767) rawPhaseA -= 65536;
    rawPhaseA = rawPhaseA / 10.0;

    var eRpm = (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];
    var poles = parseInt(state.cfg.poles, 10) || 4;
    var mechRpm = Math.max(0, eRpm / poles);

    var pitchRaw = (bytes[38] << 8) | bytes[39];
    if (pitchRaw > 32767) pitchRaw -= 65536;

    var modes = { 0: "EASYGO", 1: "ECO", 2: "SPORT", 3: "RACE", 4: "BOOST" };
    var modeName = modes[bytes[46]] || ("MODE " + bytes[46]);

    var cTempC = bytes[48] - 66;
    var mTempC = bytes[50] - 66;

    state.telem.volts = rawV;
    state.telem.soc = voltsToSoc26S(rawV);
    state.telem.packAmps = rawPackA;
    state.telem.phaseAmps = rawPhaseA;
    state.telem.kw = (rawV * rawPackA) / 1000.0;
    state.telem.speed = rpmToSpeed(mechRpm);
    state.telem.pitch = Math.round(pitchRaw / 10);
    state.telem.mode = modeName;
    state.telem.ctrlTemp = Math.round((cTempC * 9) / 5 + 32);
    state.telem.motTemp = Math.round((mTempC * 9) / 5 + 32);
  }

  function formatHexDiff(bytes, prev) {
    var parts = [];
    var diffs = [];
    for (var i = 0; i < bytes.length; i++) {
      var h = ("0" + bytes[i].toString(16).toUpperCase()).slice(-2);
      if (prev && prev.length === bytes.length && prev[i] !== bytes[i]) {
        parts.push("[" + h + "]");
        var ph = ("0" + prev[i].toString(16).toUpperCase()).slice(-2);
        diffs.push("B" + i + ":" + ph + "->" + h);
      } else {
        parts.push(h);
      }
    }
    return parts.join(" ") + (diffs.length ? " | d: " + diffs.slice(0, 6).join(", ") : "");
  }

  function connectBle(target) {
    if (!navigator.bluetooth) {
      alert("Web Bluetooth not available in this browser.");
      return;
    }
    var slot = target === "ctrl" ? state.bleCtrl : state.bleBms;
    var label = target === "ctrl" ? "CTRL" : "BMS";
    logLine(label + ": Opening BLE picker...");

    navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [
        "0000ffe0-0000-1000-8000-00805f9b34fb",
        "0000ff00-0000-1000-8000-00805f9b34fb",
        "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
        "0000180f-0000-1000-8000-00805f9b34fb"
      ]
    }).then(function (device) {
      slot.device = device;
      slot.writeChars = [];
      logLine(label + ": Selected " + (device.name || device.id));
      device.addEventListener("gattserverdisconnected", function () {
        logLine(label + ": Disconnected.");
        updateBleBadges();
      });
      return device.gatt.connect();
    }).then(function (server) {
      slot.server = server;
      updateBleBadges();
      logLine(label + ": Connected. Discovering services...");
      return server.getPrimaryServices();
    }).then(function (services) {
      var chain = Promise.resolve();
      services.forEach(function (svc) {
        chain = chain.then(function () {
          logLine(label + " SVC: " + svc.uuid);
          return svc.getCharacteristics().then(function (chars) {
            chars.forEach(function (ch) {
              var p = ch.properties;
              var flags = [];
              if (p.read) flags.push("R");
              if (p.write) flags.push("W");
              if (p.writeWithoutResponse) flags.push("WNR");
              if (p.notify) flags.push("N");
              if (p.indicate) flags.push("I");
              logLine("  CHR " + ch.uuid + " [" + flags.join("/") + "]");
              if (p.write || p.writeWithoutResponse) {
                slot.writeChars.push(ch);
              }
              if (p.notify || p.indicate) {
                ch.startNotifications().then(function () {
                  ch.addEventListener("characteristicvaluechanged", function (ev) {
                    var dv = ev.target.value;
                    var arr = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
                    logLine(label + " RX (" + arr.length + "B): " + formatHexDiff(arr, slot.lastBytes));
                    slot.lastBytes = arr.slice();
                    if (target === "ctrl") {
                      parseVtbPacket(arr);
                    } else if (arr.length >= 6 && arr[0] === 0xdd) {
                      var bSoc = arr[23];
                      if (bSoc >= 0 && bSoc <= 100) state.telem.bmsSoc = bSoc;
                    }
                  });
                }).catch(function () {});
              }
            });
          });
        });
      });
      return chain;
    }).catch(function (err) {
      logLine(label + " ERR: " + (err && err.message ? err.message : err));
    });
  }

  function updateBleBadges() {
    var cOn = state.bleCtrl.device && state.bleCtrl.device.gatt && state.bleCtrl.device.gatt.connected;
    var bOn = state.bleBms.device && state.bleBms.device.gatt && state.bleBms.device.gatt.connected;
    if ($("pill-ctrl")) {
      $("pill-ctrl").textContent = cOn ? "CTRL: ON" : "CTRL: OFF";
      $("pill-ctrl").classList.toggle("online", !!cOn);
    }
    if ($("pill-bms")) {
      $("pill-bms").textContent = bOn ? "BMS: ON" : "BMS: OFF";
      $("pill-bms").classList.toggle("online", !!bOn);
    }
  }

  function sendHexPacket() {
    if (!state.txArmed) {
      alert("Arm BLE Writes first.");
      return;
    }
    var target = $("tx-target") ? $("tx-target").value : "ctrl";
    var slot = target === "ctrl" ? state.bleCtrl : state.bleBms;
    if (!slot.writeChars.length) {
      alert("No writable characteristic found on " + target.toUpperCase());
      return;
    }
    var raw = ($("tx-hex-input").value || "").replace(/[^0-9a-fA-F]/g, "");
    if (!raw || raw.length % 2 !== 0) {
      alert("Enter valid hex pairs (e.g. A5 5A 01 02).");
      return;
    }
    var bytes = new Uint8Array(raw.length / 2);
    for (var i = 0; i < raw.length; i += 2) {
      bytes[i / 2] = parseInt(raw.substr(i, 2), 16);
    }
    var ch = slot.writeChars[0];
    var op = ch.properties.writeWithoutResponse ? ch.writeValueWithoutResponse(bytes) : ch.writeValue(bytes);
    op.then(function () {
      logLine(target.toUpperCase() + " TX OK: " + raw.match(/.{1,2}/g).join(" ").toUpperCase());
    }).catch(function (e) {
      logLine(target.toUpperCase() + " TX ERR: " + e.message);
    });
  }

  function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      logLine("CAM ERR: getUserMedia unavailable");
      return;
    }
    if (state.camStream) {
      state.camStream.getTracks().forEach(function (t) { t.stop(); });
      state.camStream = null;
    }
    navigator.mediaDevices.getUserMedia({
      video: { facingMode: state.camFacing },
      audio: false
    }).then(function (stream) {
      state.camStream = stream;
      var vid = getCamEl();
      if (vid) {
        vid.setAttribute("playsinline", "true");
        vid.setAttribute("muted", "true");
        vid.muted = true;
        vid.srcObject = stream;
        vid.play().catch(function () {});
      }
      logLine("CAM: Stream active (" + state.camFacing + ")");
    }).catch(function (e) {
      logLine("CAM ERR: " + e.message);
    });
  }

  function drawRacingOverlay() {
    var canvas = $("hud-canvas");
    var vid = getCamEl();
    if (!canvas) return;
    var rect = canvas.getBoundingClientRect();
    if (rect.width > 10 && rect.height > 10) {
      if (canvas.width !== Math.round(rect.width) || canvas.height !== Math.round(rect.height)) {
        canvas.width = Math.round(rect.width);
        canvas.height = Math.round(rect.height);
      }
    }
    var ctx = canvas.getContext("2d");
    var w = canvas.width;
    var h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    if (vid && vid.readyState >= 2) {
      var vw = vid.videoWidth || w;
      var vh = vid.videoHeight || h;
      var scale = Math.max(w / vw, h / vh);
      var dw = vw * scale;
      var dh = vh * scale;
      ctx.drawImage(vid, (w - dw) / 2, (h - dh) / 2, dw, dh);
    } else {
      ctx.fillStyle = "#080d14";
      ctx.fillRect(0, 0, w, h);
    }

    var rightInset = 76;
    var leftInset = state.viewMode === "mode-full-cam" ? 76 : 10;
    var usableW = Math.max(160, w - leftInset - rightInset);
    var cx = leftInset + usableW / 2;

    ctx.fillStyle = "rgba(7, 11, 17, 0.72)";
    ctx.fillRect(leftInset, 8, usableW, 26);
    ctx.font = "700 11px -apple-system, sans-serif";
    ctx.fillStyle = "#00e5ff";
    ctx.textAlign = "center";
    var topTxt = "VTB MAX \u2022 " + state.telem.mode + " \u2022 " + state.telem.volts.toFixed(1) + "V";
    ctx.fillText(topTxt, cx, 25);

    var battPct = state.telem.bmsSoc !== null ? state.telem.bmsSoc : state.telem.soc;
    var battStr = battPct !== null ? battPct + "%" : "--%";
    var cells = [
      { k: "SPEED", v: Math.round(state.telem.speed) + " " + state.cfg.units.toUpperCase() },
      { k: "POWER", v: state.telem.kw.toFixed(1) + " kW" },
      { k: "PACK/PH", v: Math.round(state.telem.packAmps) + "A / " + Math.round(state.telem.phaseAmps) + "A" },
      { k: "BATTERY", v: battStr },
      { k: "CTRL/MOT", v: state.telem.ctrlTemp + "F / " + state.telem.motTemp + "F" },
      { k: "PITCH", v: state.telem.pitch + " deg" }
    ];

    var isSplit = usableW < 420;
    var barH = isSplit ? 64 : 38;
    var barY = h - barH - 8;
    ctx.fillStyle = "rgba(7, 11, 17, 0.78)";
    ctx.fillRect(leftInset, barY, usableW, barH);

    var cols = isSplit ? 3 : 6;
    var colW = usableW / cols;
    for (var i = 0; i < cells.length; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var x = leftInset + col * colW + colW / 2;
      var y = barY + (isSplit ? row * 30 + 13 : 14);
      ctx.font = "700 9px -apple-system, sans-serif";
      ctx.fillStyle = "#8a9bb2";
      ctx.fillText(cells[i].k, x, y);
      ctx.font = "800 12px -apple-system, sans-serif";
      ctx.fillStyle = "#ffffff";
      ctx.fillText(cells[i].v, x, y + 14);
    }

    requestAnimationFrame(drawRacingOverlay);
  }

  function showVideoModal(blob, ext) {
    var old = $("vtb-video-modal");
    if (old) old.remove();

    var url = URL.createObjectURL(blob);
    var fileName = "vtb-racing-" + Date.now() + "." + ext;

    var modal = document.createElement("div");
    modal.id = "vtb-video-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9999;background:rgba(5,8,13,0.94);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px;gap:12px;";

    var title = document.createElement("div");
    title.textContent = "Recording Ready (" + (blob.size / (1024 * 1024)).toFixed(1) + " MB)";
    title.style.cssText = "color:#00e5ff;font-weight:800;font-size:15px;";

    var vid = document.createElement("video");
    vid.src = url;
    vid.controls = true;
    vid.playsInline = true;
    vid.style.cssText = "max-width:82%;max-height:58vh;border:1px solid #00e5ff;border-radius:10px;background:#000;";

    var row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;flex-wrap:wrap;justify-content:center;";

    var saveBtn = document.createElement("button");
    saveBtn.textContent = "Save / Share Video";
    saveBtn.style.cssText = "background:#00e5ff;color:#05080d;border:none;border-radius:8px;padding:10px 16px;font-weight:800;font-size:13px;cursor:pointer;";
    saveBtn.onclick = function () {
      var file = new File([blob], fileName, { type: blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: "VTB Racing HUD" }).catch(function () {});
      } else {
        var a = document.createElement("a");
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    };

    var closeBtn = document.createElement("button");
    closeBtn.textContent = "Close";
    closeBtn.style.cssText = "background:#1e293b;color:#fff;border:1px solid #334155;border-radius:8px;padding:10px 16px;font-weight:700;font-size:13px;cursor:pointer;";
    closeBtn.onclick = function () {
      URL.revokeObjectURL(url);
      modal.remove();
      var liveVid = getCamEl();
      if (liveVid && liveVid.paused) {
        liveVid.play().catch(function () {});
      }
    };

    row.appendChild(saveBtn);
    row.appendChild(closeBtn);
    modal.appendChild(title);
    modal.appendChild(vid);
    modal.appendChild(row);
    document.body.appendChild(modal);
  }

  function toggleRecord() {
    var btn = $("btn-record");
    var pill = $("rec-pill");
    if (state.isRecording) {
      state.isRecording = false;
      if (btn) btn.classList.remove("recording");
      if (btn) btn.textContent = "\u25cf REC";
      if (pill) pill.classList.add("hidden");
      if (state.mediaRecorder && state.mediaRecorder.state !== "inactive") {
        state.mediaRecorder.stop();
      }
      return;
    }

    var canvas = $("hud-canvas");
    if (!canvas || !canvas.captureStream) {
      alert("Canvas recording not supported on this browser.");
      return;
    }
    var stream = canvas.captureStream(30);
    var mime = "";
    var ext = "webm";
    if (window.MediaRecorder) {
      if (MediaRecorder.isTypeSupported("video/mp4")) {
        mime = "video/mp4";
        ext = "mp4";
      } else if (MediaRecorder.isTypeSupported("video/webm;codecs=vp9")) {
        mime = "video/webm;codecs=vp9";
      } else if (MediaRecorder.isTypeSupported("video/webm")) {
        mime = "video/webm";
      }
    }
    try {
      state.recChunks = [];
      state.mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      state.mediaRecorder.ondataavailable = function (e) {
        if (e.data && e.data.size > 0) state.recChunks.push(e.data);
      };
      state.mediaRecorder.onstop = function () {
        var blob = new Blob(state.recChunks, { type: mime || "video/mp4" });
        showVideoModal(blob, ext);
      };
      state.mediaRecorder.start(500);
      state.isRecording = true;
      state.recStart = Date.now();
      if (btn) {
        btn.classList.add("recording");
        btn.textContent = "\u25a0 STOP";
      }
      if (pill) pill.classList.remove("hidden");
    } catch (e) {
      alert("Record error: " + e.message);
    }
  }

  function initMap() {
    var mapEl = getMapEl();
    if (!window.L || !mapEl) {
      logLine("MAP ERR: Leaflet or #map container missing");
      return;
    }
    state.gps.map = L.map(mapEl, {
      zoomControl: false,
      attributionControl: false
    }).setView([38.2431, -93.3821], 15);

    applyMapLayer();

    state.gps.poly = L.polyline([], { color: "#00e5ff", weight: 4 }).addTo(state.gps.map);
    state.gps.marker = L.circleMarker([38.2431, -93.3821], {
      radius: 7,
      fillColor: "#00e676",
      color: "#ffffff",
      weight: 2,
      fillOpacity: 1
    }).addTo(state.gps.map);

    setTimeout(function () {
      if (state.gps.map) state.gps.map.invalidateSize(true);
    }, 200);

    if (navigator.geolocation) {
      navigator.geolocation.watchPosition(function (pos) {
        if ($("pill-gps")) {
          $("pill-gps").textContent = "GPS: LOCK";
          $("pill-gps").classList.add("online");
        }
        var lat = pos.coords.latitude;
        var lng = pos.coords.longitude;
        var ll = [lat, lng];
        state.gps.marker.setLatLng(ll);
        state.gps.map.panTo(ll, { animate: false });
        if (!state.gps.paused) {
          if (state.gps.lastLatLng) {
            var dMeters = state.gps.map.distance(state.gps.lastLatLng, ll);
            if (dMeters > 2) {
              var add = state.cfg.units === "kmh" ? dMeters / 1000 : dMeters / 1609.344;
              state.telem.tripMi += add;
              state.gps.coords.push(ll);
              state.gps.poly.setLatLngs(state.gps.coords);
              state.gps.lastLatLng = ll;
            }
          } else {
            state.gps.lastLatLng = ll;
            state.gps.coords.push(ll);
          }
        }
      }, function () {}, { enableHighAccuracy: true, maximumAge: 2000 });
    }
  }

  function applyMapLayer() {
    if (!state.gps.map) return;
    if (state.gps.tileLayer) {
      state.gps.map.removeLayer(state.gps.tileLayer);
    }
    var p = state.cfg.mapProvider;
    var k = (state.cfg.mapKey || "").trim();
    var url = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}";
    if (p === "esri-sat") {
      url = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
    } else if (p === "osm") {
      url = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
    } else if (p === "mapbox-dark" && k) {
      url = "https://api.mapbox.com/styles/v1/mapbox/dark-v11/tiles/{z}/{x}/{y}?access_token=" + k;
    } else if (p === "mapbox-sat" && k) {
      url = "https://api.mapbox.com/styles/v1/mapbox/satellite-streets-v12/tiles/{z}/{x}/{y}?access_token=" + k;
    } else if (p === "stadia-dark" && k) {
      url = "https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}{r}.png?api_key=" + k;
    } else if (p === "custom" && state.cfg.customXyz) {
      url = state.cfg.customXyz.replace("{apikey}", k).replace("{key}", k);
    }
    state.gps.tileLayer = L.tileLayer(url, { maxZoom: 19 }).addTo(state.gps.map);
  }

  function refreshHud() {
    if ($("val-speed")) $("val-speed").textContent = Math.round(state.telem.speed);
    if ($("lbl-speed-unit")) $("lbl-speed-unit").textContent = state.cfg.units.toUpperCase();
    var b = state.telem.bmsSoc !== null ? state.telem.bmsSoc : state.telem.soc;
    if ($("val-batt")) $("val-batt").textContent = b !== null ? b : "--";
    if ($("val-trip")) $("val-trip").textContent = state.telem.tripMi.toFixed(1);
    if ($("lbl-trip-unit")) $("lbl-trip-unit").textContent = state.cfg.units === "kmh" ? "KM" : "MI";

    if ($("d-volts")) $("d-volts").textContent = state.telem.volts.toFixed(1) + " V";
    if ($("d-kw")) $("d-kw").textContent = state.telem.kw.toFixed(1) + " kW";
    if ($("d-phase-a")) $("d-phase-a").textContent = Math.round(state.telem.phaseAmps) + " A";
    if ($("d-pack-a")) $("d-pack-a").textContent = Math.round(state.telem.packAmps) + " A";
    if ($("d-ctrl-t")) $("d-ctrl-t").textContent = state.telem.ctrlTemp + " \u00b0F";
    if ($("d-mot-t")) $("d-mot-t").textContent = state.telem.motTemp + " \u00b0F";
    if ($("d-pitch")) $("d-pitch").textContent = state.telem.pitch + "\u00b0";
    if ($("d-mode")) $("d-mode").textContent = state.telem.mode;

    if (state.isRecording && $("rec-timer")) {
      var sec = Math.floor((Date.now() - state.recStart) / 1000);
      var m = ("0" + Math.floor(sec / 60)).slice(-2);
      var s = ("0" + (sec % 60)).slice(-2);
      $("rec-timer").textContent = m + ":" + s;
    }
  }

  function toggleDemo() {
    var btn = $("btn-demo");
    if (state.demoTimer) {
      clearInterval(state.demoTimer);
      state.demoTimer = null;
      if (btn) btn.textContent = "Start Bench Demo";
      return;
    }
    if (btn) btn.textContent = "Stop Bench Demo";
    var t = 0;
    state.demoTimer = setInterval(function () {
      t += 0.15;
      var rpm = 2600 + Math.sin(t) * 2400;
      state.telem.volts = 106.2;
      state.telem.soc = 92;
      state.telem.packAmps = Math.max(0, 85 + Math.sin(t) * 75);
      state.telem.phaseAmps = state.telem.packAmps * 2.1;
      state.telem.kw = (state.telem.volts * state.telem.packAmps) / 1000;
      state.telem.speed = rpmToSpeed(rpm);
      state.telem.ctrlTemp = 114;
      state.telem.motTemp = 138;
      state.telem.pitch = Math.round(8 + Math.sin(t * 0.7) * 12);
      state.telem.mode = "RACE";
      state.telem.tripMi += 0.01;
    }, 150);
  }

  function closeDrawer() {
    if ($("settings-drawer")) $("settings-drawer").classList.add("hidden");
    if ($("drawer-backdrop")) $("drawer-backdrop").classList.add("hidden");
  }

  function bindEvents() {
    if ($("btn-left-sig")) {
      $("btn-left-sig").onclick = function () {
        state.telem.leftSig = !state.telem.leftSig;
        $("btn-left-sig").classList.toggle("active", state.telem.leftSig);
      };
    }
    if ($("btn-right-sig")) {
      $("btn-right-sig").onclick = function () {
        state.telem.rightSig = !state.telem.rightSig;
        $("btn-right-sig").classList.toggle("active", state.telem.rightSig);
      };
    }
    if ($("btn-high-beam")) {
      $("btn-high-beam").onclick = function () {
        state.telem.highBeam = !state.telem.highBeam;
        $("btn-high-beam").classList.toggle("active", state.telem.highBeam);
      };
    }
    if ($("btn-view-mode")) {
      $("btn-view-mode").onclick = function () {
        var order = ["mode-split", "mode-full-cam", "mode-full-map"];
        var labels = { "mode-split": "SPLIT", "mode-full-cam": "CAM", "mode-full-map": "MAP" };
        var idx = (order.indexOf(state.viewMode) + 1) % order.length;
        state.viewMode = order[idx];
        document.body.className = state.viewMode;
        $("btn-view-mode").textContent = labels[state.viewMode];
        if (state.gps.map) {
          setTimeout(function () { state.gps.map.invalidateSize(true); }, 80);
        }
      };
    }
    if ($("btn-cam-toggle")) {
      $("btn-cam-toggle").onclick = function () {
        state.camFacing = state.camFacing === "environment" ? "user" : "environment";
        $("btn-cam-toggle").textContent = state.camFacing === "environment" ? "REAR" : "FRONT";
        startCamera();
      };
    }
    if ($("btn-record")) $("btn-record").onclick = toggleRecord;
    if ($("btn-settings")) {
      $("btn-settings").onclick = function () {
        if ($("settings-drawer")) $("settings-drawer").classList.remove("hidden");
        if ($("drawer-backdrop")) $("drawer-backdrop").classList.remove("hidden");
      };
    }
    if ($("btn-close-settings")) $("btn-close-settings").onclick = closeDrawer;
    if ($("drawer-backdrop")) $("drawer-backdrop").onclick = closeDrawer;

    var tabs = document.querySelectorAll(".tab-btn");
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].onclick = function () {
        var target = this.getAttribute("data-tab");
        for (var j = 0; j < tabs.length; j++) tabs[j].classList.remove("active");
        this.classList.add("active");
        var panes = document.querySelectorAll(".tab-panel, .tab-pane");
        for (var k = 0; k < panes.length; k++) {
          panes[k].classList.toggle("active", panes[k].id === target);
        }
      };
    }

    if ($("btn-connect-ctrl")) $("btn-connect-ctrl").onclick = function () { connectBle("ctrl"); };
    if ($("btn-connect-bms")) $("btn-connect-bms").onclick = function () { connectBle("bms"); };
    if ($("btn-demo")) $("btn-demo").onclick = toggleDemo;

    if ($("btn-save-gearing")) {
      $("btn-save-gearing").onclick = function () {
        state.cfg.units = $("cfg-units").value;
        state.cfg.poles = parseInt($("cfg-poles").value, 10) || 4;
        state.cfg.primary = parseFloat($("cfg-primary").value) || 1.0;
        state.cfg.frontT = parseInt($("cfg-front-t").value, 10) || 13;
        state.cfg.rearT = parseInt($("cfg-rear-t").value, 10) || 48;
        state.cfg.tireIn = parseFloat($("cfg-tire-in").value) || 25.5;
        saveCfg();
        updateRatioBadge();
      };
    }

    if ($("btn-apply-map")) {
      $("btn-apply-map").onclick = function () {
        state.cfg.mapProvider = $("cfg-map-style").value;
        state.cfg.mapKey = $("cfg-map-key").value;
        state.cfg.customXyz = $("cfg-map-xyz").value;
        saveCfg();
        applyMapLayer();
      };
    }

    if ($("btn-route-pause")) {
      $("btn-route-pause").onclick = function () {
        state.gps.paused = !state.gps.paused;
        $("btn-route-pause").textContent = state.gps.paused ? "Resume Route" : "Pause Route";
      };
    }
    if ($("btn-route-clear")) {
      $("btn-route-clear").onclick = function () {
        state.gps.coords = [];
        state.gps.lastLatLng = null;
        state.telem.tripMi = 0;
        if (state.gps.poly) state.gps.poly.setLatLngs([]);
      };
    }

    if ($("btn-arm-tx")) {
      $("btn-arm-tx").onclick = function () {
        state.txArmed = !state.txArmed;
        $("btn-arm-tx").textContent = state.txArmed ? "DISARM WRITES" : "ARM BLE WRITES";
        $("btn-arm-tx").classList.toggle("armed", state.txArmed);
        if ($("btn-send-hex")) $("btn-send-hex").disabled = !state.txArmed;
      };
    }
    if ($("btn-send-hex")) $("btn-send-hex").onclick = sendHexPacket;
    if ($("btn-copy-log")) {
      $("btn-copy-log").onclick = function () {
        var txt = state.txLog.join("\n");
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).catch(function () {});
        }
        alert("Copied " + state.txLog.length + " log lines.");
      };
    }
    if ($("btn-clear-log")) {
      $("btn-clear-log").onclick = function () {
        state.txLog = [];
        if ($("hex-log")) $("hex-log").textContent = "";
      };
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    loadCfg();
    syncInputs();
    bindEvents();
    initMap();
    startCamera();
    drawRacingOverlay();
    setInterval(refreshHud, 120);
    logLine("HUD Ready (ES5 Safe + Map/Camera IDs Synced).");
  });
})();
