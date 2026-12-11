// An area marked "Optional" is saved as several rows: the first row carries the
// flags, and the extra combo layers (Closed Cell + Open Cell, ...) are the rows
// right after it. Those extra layer rows are NOT flagged optional themselves, so
// anything that lists the regular scope or adds up prices must skip them, and
// add their cost to the option instead - otherwise the layer is charged twice
// (once as regular work, once inside the option).
export function optionalLayerInfo(areas) {
  const sorted = [...(areas || [])].sort((a, b) => (a.order_index || 0) - (b.order_index || 0));
  const layerIds = new Set();
  const layersByPrimary = {};
  sorted
    .filter(p => p.is_optional && (p.order_index || 0) % 10 === 0)
    .forEach(p => {
      const layers = sorted.filter(r =>
        r.id !== p.id && r.floor_id === p.floor_id && !r.is_optional &&
        r.order_index > p.order_index && r.order_index < p.order_index + 10);
      layersByPrimary[p.id] = layers;
      layers.forEach(r => layerIds.add(r.id));
    });
  return { layerIds, layersByPrimary };
}
