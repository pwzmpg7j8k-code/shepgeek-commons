'use strict';
// 每个组合独立加载，配置仅在内存中替换。没有网络、文件写入或真实微信存储。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.resolve(__dirname, '..');
module.exports = function sandbox(ids) {
  let current;
  const cache = new Map();
  const events = [];
  const record = evt => events.push(evt);
  const app = { globalData: { idState: 'ok', regPrompted: true } };
  const wx = {
    getStorageSync() {}, setStorageSync() {}, removeStorageSync() {},
    getSystemInfoSync: () => ({ windowWidth: 375, statusBarHeight: 20 }),
    getWindowInfo: () => ({ windowWidth: 375, statusBarHeight: 20 }),
    showModal: record, showToast: record, showActionSheet: opts => { record(opts); if (opts.success) opts.success({ tapIndex: 0 }); }, reLaunch: record, redirectTo: record,
    navigateTo: record, setNavigationBarTitle() {}, hideLoading() {}
  };
  const ctx = vm.createContext({ wx, console, Page(p) { current = p; },
    getApp: () => app, getCurrentPages: () => [current],
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {} });
  function load(file) {
    const filename = require.resolve(file);
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = { exports: {} };
    cache.set(filename, mod);
    const local = name => load(path.resolve(path.dirname(filename), name));
    const code = fs.readFileSync(filename, 'utf8');
    vm.runInContext('(function(require,module,exports){' + code + '\n})', ctx,
      { filename })(local, mod, mod.exports);
    return mod.exports;
  }
  cache.set(require.resolve('../utils/module-config'), { exports: ids });
  cache.set(require.resolve('../utils/roster-service'), { exports: { on: () => true, moduleConfig: () => Promise.resolve({ ok: true, config: require('../utils/park-module-config').getParkConfig('P001'), visibleModules: ids }), self: () => Promise.resolve({ ok: false }), list: () => Promise.resolve({ ok: true, people: [] }), add: () => Promise.resolve({ ok: true }), update: () => Promise.resolve({ ok: true }), setModule: () => Promise.resolve({ ok: true }), setBusinessItem: () => Promise.resolve({ ok: true }), moduleConfig: () => Promise.resolve({ ok: true, config: require('../utils/park-module-config').getParkConfig('P001') }), setModule: () => Promise.resolve({ ok: true, config: require('../utils/park-module-config').getParkConfig('P001') }) } });
  cache.set(require.resolve('../utils/cloud-sync'), { exports: {
    pullAll: async () => ({ skipped: 'SANDBOX' })
  } });
  const store = load(path.join(root, 'utils/store'));
  const data = store.load();
  data.__sandbox = true;
  data.currentUser = 'test';
  store.load = () => data;
  function page(name, role, query = {}) {
    data.role = role;
    const file = path.join(root, 'pages', name, name + '.js');
    cache.delete(file);
    load(file);
    const p = current;
    p.route = 'pages/' + name + '/' + name;
    p.setData = (v, cb) => { Object.assign(p.data, v); if (cb) cb.call(p); };
    if (p.onLoad) p.onLoad(query);
    if (p.onShow) p.onShow();
    return p;
  }
  return { store, data, page, events };
};
