// «Sentido de la ruta»: small capsules on the track pointing the way it is walked/ridden, one every ~110 px on
// screen (recomputed on zoom). An overlay of the layers control; whether it is shown is remembered per browser.
// Shared by the route page (track.html) and the viewer (visor.js).
//   const arrows = gpxDirArrows(map, layersCtl);   arrows.set([[lat, lon], ...]);   arrows.clear();
(function () {
  const KEY = 'track-dir-arrows';
  window.gpxDirArrows = function (map, layersCtl) {
    map.createPane('dirPane').style.zIndex = 450;   // above the lines (400), below markers (600)
    map.getPane('dirPane').style.pointerEvents = 'none';
    const layer = L.layerGroup();
    let lls = [];
    const draw = () => {
      layer.clearLayers();
      if (!map.hasLayer(layer) || lls.length < 2) return;
      const pp = lls.map(ll => map.latLngToLayerPoint(ll));
      const STEP = 110;
      let next = STEP / 2, acc = 0;
      for (let i = 1; i < pp.length; i++) {
        const a = pp[i - 1], b = pp[i], seg = a.distanceTo(b);
        while (seg > 0 && acc + seg >= next) {
          const f = (next - acc) / seg;
          // Direction from a short stretch around the point, so a GPS zigzag does not turn the capsule
          const j0 = Math.max(0, i - 3), j1 = Math.min(pp.length - 1, i + 2);
          const ang = Math.atan2(pp[j1].y - pp[j0].y, pp[j1].x - pp[j0].x) * 180 / Math.PI;
          const ll = map.layerPointToLatLng(L.point(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f));
          L.marker(ll, { pane: 'dirPane', interactive: false, keyboard: false, icon: L.divIcon({ className: 'dir-arrow', iconSize: [20, 12], iconAnchor: [10, 6],
            html: `<svg width="20" height="12" viewBox="0 0 20 12" style="transform:rotate(${ang.toFixed(0)}deg)"><rect x="1" y="1" width="18" height="10" rx="5"/><path d="M5.5 6 H13.5 M10.5 3.2 L13.5 6 L10.5 8.8"/></svg>` }) }).addTo(layer);
          next += STEP;
        }
        acc += seg;
      }
    };
    let on = true;
    try { on = localStorage.getItem(KEY) !== '0'; } catch {}
    if (on) layer.addTo(map);
    layersCtl.addOverlay(layer, 'Sentido de la ruta');
    map.on('zoomend', draw);
    map.on('overlayadd overlayremove', e => {
      if (e.layer !== layer) return;
      try { localStorage.setItem(KEY, e.type === 'overlayadd' ? '1' : '0'); } catch {}
      draw();
    });
    return { set(l) { lls = l || []; map.whenReady(draw); }, clear() { lls = []; layer.clearLayers(); } };
  };
})();
