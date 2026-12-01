/* Runs structural analysis off the main thread. Keeps the last member sizes for warm-started re-sizing. */
importScripts("frame3d.js", "model.js");
let warm = null, warmSite = null;
onmessage = (e) => {
  const { id, siteId, voxels, params, cold } = e.data;
  const site = Wander.SITES.find((s) => s.id === siteId);
  if (cold || warmSite !== siteId) warm = null;
  let result;
  try {
    result = Wander.analyze(site, voxels, Object.assign({}, params, { warmSizes: warm }));
  } catch (err) {
    result = { ok: false, error: String(err && err.message || err) };
  }
  if (result && result.sizes) { warm = result.sizes; warmSite = siteId; }
  postMessage({ id, result });
};
