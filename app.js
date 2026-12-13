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
  mapOpen: false,
  mapStyle: "SAT",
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
  maxMph: 0,
  ctrlTempF: 94,
  motTempF: 112,
  tripMiles: 0,
  frontT: 13,
  rearT: 54,
  tireOd: 25.5,
  primaryRatio: 2.38,
  heading: 0
};

var camStream = null;
var facingMode = "environment";
var isMirrored = false;
var showGuides = false;
var bleDevice = null;
var bleTxChar = null;
var lastCoords = null;

var routePoints = [];
var mapZoomLevel = 16;
var mapFollow = true;
var mapCenter = { lat: 38.2431, lon: -93.3816 };
var mapPanOffset = { x: 0, y: 0 };
var isDraggingMap = false;
var dragStart = { x: 0, y: 0 };
var tileCache = {};
var simRouteTimer = null;
var gpsWatchId = null;

try {
  var savedPts = localStorage.getItem("vtb_route_pts");
  if (savedPts) {
    var parsed = JSON.parse(savedPts);
    if (parsed && parsed.length) {
      routePoints = parsed;
      mapCenter = { lat: routePoints[routePoints.length - 1].lat, lon: routePoints[routePoints.length - 1].lon };
    }
  }
} catch (e) {}

function saveRouteStorage() {
  try {
    localStorage.setItem("vtb_route_pts", JSON.stringify(routePoints));
  } catch (e) {}
}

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

function toggleMapView() {
  state.mapOpen = !state.mapOpen;
  var stage = document.getElementById("mapStage");
  if (stage) {
    setClassFlag(stage, "hidden", !state.mapOpen);
    stage.style.display = state.mapOpen ? "block" : "none";
  }
  var mBtn = document.getElementById("mapToggleBtn");
  if (mBtn) {
    setClassFlag(mBtn, "map-active", state.mapOpen);
    mBtn.textContent = state.mapOpen ? "CAM" : "MAP";
  }
  var dBtn = document.getElementById("drawerMapBtn");
  if (dBtn) dBtn.textContent = state.mapOpen ? "SHOW CAM" : "OPEN MAP";
  if (state.mapOpen) {
    startGpsWatch();
    resizeMapCanvas();
    drawRouteMap();
    logDiag("Map open (" + state.mapStyle + ")");
  } else {
    logDiag("Camera view");
  }
}

function toggleMapStyle() {
  state.mapStyle = state.mapStyle === "SAT" ? "STREET" : (state.mapStyle === "STREET" ? "DARK" : "SAT");
  tileCache = {};
  drawRouteMap();
  logDiag("Map layer: " + state.mapStyle);
}

function mapZoom(delta) {
  mapZoomLevel = Math.max(10, Math.min(18, mapZoomLevel + delta));
  drawRouteMap();
}

function recenterMap() {
  mapFollow = true;
  mapPanOffset = { x: 0, y: 0 };
  if (routePoints.length > 0) {
    var last = routePoints[routePoints.length - 1];
    mapCenter = { lat: last.lat, lon: last.lon };
  }
  startGpsWatch();
  drawRouteMap();
  logDiag("Map centered");
}

function clearRoute() {
  routePoints = [];
  state.tripMiles = 0;
  state.maxMph = 0;
  saveRouteStorage();
  renderHUD();
  drawRouteMap();
  logDiag("Route cleared");
}

function toggleSimRoute() {
  var btn = document.getElementById("simRouteBtn");
  if (simRouteTimer) {
    clearInterval(simRouteTimer);
    simRouteTimer = null;
    if (btn) btn.textContent = "SIM ROUTE";
    logDiag("Route sim stopped");
    return;
  }
  if (btn) btn.textContent = "STOP SIM";
  var angle = 0;
  var baseLat = routePoints.length > 0 ? routePoints[routePoints.length - 1].lat : mapCenter.lat;
  var baseLon = routePoints.length > 0 ? routePoints[routePoints.length - 1].lon : mapCenter.lon;
  simRouteTimer = setInterval(function() {
    angle += 0.22;
    var lat = baseLat + Math.sin(angle) * 0.0045 + angle * 0.0003;
    var lon = baseLon + Math.cos(angle) * 0.0055 + angle * 0.0004;
    var spd = 28 + Math.round(Math.sin(angle * 2) * 14);
    recordGpsPoint(lat, lon, spd, (angle * 57.3) % 360);
  }, 900);
  logDiag("Simulating GPS trail...");
}

function exportGPX() {
  if (routePoints.length === 0) {
    logDiag("No route points recorded yet");
    return;
  }
  var gpx = '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="VTB Pegasus Dash">\n<trk><name>Surron VTB Ride</name><trkseg>\n';
  for (var i = 0; i < routePoints.length; i++) {
    var p = routePoints[i];
    gpx += '<trkpt lat="' + p.lat.toFixed(6) + '" lon="' + p.lon.toFixed(6) + '"><time>' + new Date(p.t).toISOString() + '</time></trkpt>\n';
  }
  gpx += '</trkseg></trk>\n</gpx>';
  try {
    var blob = new Blob([gpx], { type: "application/gpx+xml" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "vtb-ride-" + Date.now() + ".gpx";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    logDiag("Exported GPX (" + routePoints.length + " pts)");
  } catch (e) {
    logDiag("GPX export error");
  }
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

  if (mph > state.maxMph) state.maxMph = mph;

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

  var ptsTxt = document.getElementById("gpsPtsTxt");
  if (ptsTxt) ptsTxt.textContent = "ROUTE " + routePoints.length + " PTS";
  var rStats = document.getElementById("routeStatsLbl");
  if (rStats) rStats.textContent = routePoints.length + " pts • Top " + Math.round(state.maxMph) + " MPH";
}

function lonToTileX(lon, z) {
  return ((lon + 180) / 360) * Math.pow(2, z);
}
function latToTileY(lat, z) {
  var rad = lat * Math.PI / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, z);
}

function getTileUrl(z, wx, y) {
  if (state.mapStyle === "SAT") {
    return "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/" + z + "/" + y + "/" + wx;
  }
  if (state.mapStyle === "DARK") {
    return "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/" + z + "/" + y + "/" + wx;
  }
  return "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/" + z + "/" + y + "/" + wx;
}

function getTileImage(z, x, y) {
  var n = Math.pow(2, z);
  var wx = ((x % n) + n) % n;
  if (y < 0 || y >= n) return null;
  var key = state.mapStyle + "/" + z + "/" + wx + "/" + y;
  if (tileCache[key]) return tileCache[key];
  var img = new Image();
  img.onload = function() {
    img._ok = true;
    if (state.mapOpen) drawRouteMap();
  };
  img.onerror = function() {
    img._err = true;
    if (state.mapOpen) drawRouteMap();
  };
  img.src = getTileUrl(z, wx, y);
  tileCache[key] = img;
  return img;
}

function resizeMapCanvas() {
  var canvas = document.getElementById("routeCanvas");
  if (!canvas) return;
  var dpr = window.devicePixelRatio || 1;
  var w = window.innerWidth || document.documentElement.clientWidth || 800;
  var h = window.innerHeight || document.documentElement.clientHeight || 400;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  canvas.style.width = w + "px";
  canvas.style.height = h + "px";
}

function drawRouteMap() {
  var canvas = document.getElementById("routeCanvas");
  if (!canvas || !state.mapOpen) return;
  if (canvas.width === 0 || canvas.height === 0) resizeMapCanvas();
  var ctx = canvas.getContext("2d");
  if (!ctx) return;

  var dpr = window.devicePixelRatio || 1;
  var w = canvas.width;
  var h = canvas.height;
  var tileSize = 256 * dpr;

  ctx.fillStyle = "#0b1322";
  ctx.fillRect(0, 0, w, h);

  var cxTile = lonToTileX(mapCenter.lon, mapZoomLevel);
  var cyTile = latToTileY(mapCenter.lat, mapZoomLevel);

  var centerPxX = w / 2 + mapPanOffset.x * dpr;
  var centerPxY = h / 2 + mapPanOffset.y * dpr;

  var startTileX = Math.floor(cxTile - centerPxX / tileSize) - 1;
  var endTileX = Math.ceil(cxTile + (w - centerPxX) / tileSize) + 1;
  var startTileY = Math.floor(cyTile - centerPxY / tileSize) - 1;
  var endTileY = Math.ceil(cyTile + (h - centerPxY) / tileSize) + 1;

  var anyTileDrawn = false;
  var anyTileFailed = false;

  for (var tx = startTileX; tx <= endTileX; tx++) {
    for (var ty = startTileY; ty <= endTileY; ty++) {
      var img = getTileImage(mapZoomLevel, tx, ty);
      var drawX = centerPxX + (tx - cxTile) * tileSize;
      var drawY = centerPxY + (ty - cyTile) * tileSize;
      if (img && img._ok && img.naturalWidth > 0) {
        ctx.drawImage(img, drawX, drawY, tileSize, tileSize);
        anyTileDrawn = true;
      } else {
        if (img && img._err) anyTileFailed = true;
        ctx.strokeStyle = "rgba(0, 229, 255, 0.16)";
        ctx.lineWidth = 1 * dpr;
        ctx.strokeRect(drawX, drawY, tileSize, tileSize);
      }
    }
  }

  ctx.save();
  ctx.strokeStyle = anyTileDrawn ? "rgba(0, 229, 255, 0.18)" : "rgba(0, 229, 255, 0.28)";
  ctx.lineWidth = 1.5 * dpr;
  for (var r = 1; r <= 3; r++) {
    ctx.beginPath();
    ctx.arc(centerPxX, centerPxY, r * 95 * dpr, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(centerPxX - 280 * dpr, centerPxY);
  ctx.lineTo(centerPxX + 280 * dpr, centerPxY);
  ctx.moveTo(centerPxX, centerPxY - 280 * dpr);
  ctx.lineTo(centerPxX, centerPxY + 280 * dpr);
  ctx.stroke();
  ctx.restore();

  if (routePoints.length > 0) {
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (routePoints.length > 1) {
      ctx.beginPath();
      for (var i = 0; i < routePoints.length; i++) {
        var px = centerPxX + (lonToTileX(routePoints[i].lon, mapZoomLevel) - cxTile) * tileSize;
        var py = centerPxY + (latToTileY(routePoints[i].lat, mapZoomLevel) - cyTile) * tileSize;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = "rgba(0, 229, 255, 0.35)";
      ctx.lineWidth = 10 * dpr;
      ctx.stroke();

      ctx.strokeStyle = "#00e5ff";
      ctx.lineWidth = 4 * dpr;
      ctx.stroke();

      var sx = centerPxX + (lonToTileX(routePoints[0].lon, mapZoomLevel) - cxTile) * tileSize;
      var sy = centerPxY + (latToTileY(routePoints[0].lat, mapZoomLevel) - cyTile) * tileSize;
      ctx.fillStyle = "#10b981";
      ctx.beginPath();
      ctx.arc(sx, sy, 6 * dpr, 0, Math.PI * 2);
      ctx.fill();
    }

    var last = routePoints[routePoints.length - 1];
    var lx = centerPxX + (lonToTileX(last.lon, mapZoomLevel) - cxTile) * tileSize;
    var ly = centerPxY + (latToTileY(last.lat, mapZoomLevel) - cyTile) * tileSize;

    ctx.fillStyle = "rgba(0, 229, 255, 0.25)";
    ctx.beginPath();
    ctx.arc(lx, ly, 16 * dpr, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(lx, ly, 7 * dpr, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "#00e5ff";
    ctx.lineWidth = 3 * dpr;
    ctx.stroke();
    ctx.restore();
  } else {
    ctx.save();
    ctx.fillStyle = "#00e5ff";
    ctx.beginPath();
    ctx.arc(centerPxX, centerPxY, 6 * dpr, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  ctx.font = "bold " + Math.round(11 * dpr) + "px -apple-system, sans-serif";
  ctx.fillStyle = "rgba(255,255,255,0.75)";
  ctx.textAlign = "center";
  var statusLabel = state.mapStyle + " • Z" + mapZoomLevel + " • " + mapCenter.lat.toFixed(4) + ", " + mapCenter.lon.toFixed(4);
  if (anyTileFailed && !anyTileDrawn) {
    statusLabel += " (Offline GPS Grid)";
  }
  ctx.fillText(statusLabel, w / 2, h - 14 * dpr);
  ctx.restore();
}

function recordGpsPoint(lat, lon, mphVal, headingVal) {
  if (typeof mphVal === "number" && mphVal >= 0) {
    state.gpsMph = mphVal;
  }
  if (typeof headingVal === "number" && !isNaN(headingVal)) {
    state.heading = headingVal;
  }

  var distAdded = 0;
  if (lastCoords) {
    var R = 3958.8;
    var dLat = (lat - lastCoords.lat) * Math.PI / 180;
    var dLon = (lon - lastCoords.lon) * Math.PI / 180;
    var a = Math.sin(dLat/2)*Math.sin(dLat/2) + Math.cos(lastCoords.lat*Math.PI/180)*Math.cos(lat*Math.PI/180)*Math.sin(dLon/2)*Math.sin(dLon/2);
    distAdded = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    if (distAdded > 0.002 && distAdded < 0.5) {
      state.tripMiles += distAdded;
    }
  }

  if (routePoints.length === 0 || distAdded >= 0.003) {
    routePoints.push({
      lat: lat,
      lon: lon,
      mph: Math.round(state.gpsMph || 0),
      t: Date.now()
    });
    if (routePoints.length > 5000) routePoints.shift();
    saveRouteStorage();
  }

  lastCoords = { lat: lat, lon: lon };
  if (mapFollow) {
    mapCenter = { lat: lat, lon: lon };
    mapPanOffset = { x: 0, y: 0 };
  }

  renderHUD();
  if (state.mapOpen) drawRouteMap();
}

function startGpsWatch() {
  if (!("geolocation" in navigator)) {
    logDiag("GPS not supported in browser");
    return;
  }
  try {
    navigator.geolocation.getCurrentPosition(
      function(pos) {
        var c = pos.coords;
        var mphVal = (typeof c.speed === "number" && c.speed >= 0) ? (c.speed * 2.23694) : null;
        recordGpsPoint(c.latitude, c.longitude, mphVal, c.heading);
        logDiag("GPS locked (" + c.latitude.toFixed(4) + ", " + c.longitude.toFixed(4) + ")");
      },
      function(err) {
        logDiag("GPS: " + (err.message || "Allow Location in Settings > Bluefy"));
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 5000 }
    );
    if (gpsWatchId === null) {
      gpsWatchId = navigator.geolocation.watchPosition(
        function(pos) {
          var c = pos.coords;
          var mphVal = (typeof c.speed === "number" && c.speed >= 0) ? (c.speed * 2.23694) : null;
          recordGpsPoint(c.latitude, c.longitude, mphVal, c.heading);
        },
        function() {},
        { enableHighAccuracy: true, maximumAge: 1000 }
      );
    }
  } catch (e) {}
}

(function bindMapTouch() {
  var canvas = document.getElementById("routeCanvas");
  if (!canvas) return;
  canvas.addEventListener("touchstart", function(e) {
    if (e.touches.length === 1) {
      isDraggingMap = true;
      mapFollow = false;
      dragStart = {
        x: e.touches[0].clientX - mapPanOffset.x,
        y: e.touches[0].clientY - mapPanOffset.y
      };
    }
  }, { passive: true });
  canvas.addEventListener("touchmove", function(e) {
    if (isDraggingMap && e.touches.length === 1) {
      mapPanOffset.x = e.touches[0].clientX - dragStart.x;
      mapPanOffset.y = e.touches[0].clientY - dragStart.y;
      drawRouteMap();
    }
  }, { passive: true });
  canvas.addEventListener("touchend", function() {
    isDraggingMap = false;
  });
})();

window.addEventListener("resize", function() {
  if (state.mapOpen) {
    resizeMapCanvas();
    drawRouteMap();
  }
});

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

startGpsWatch();
renderHUD();
logDiag("v23 JS Active • Map & GPS Ready");
