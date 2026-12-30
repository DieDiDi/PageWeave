const startup = require('../Vendor/YankNote/dist/main/startup').default;
const serverMod = require('../Vendor/YankNote/dist/main/server');
const { registerAction } = require('../Vendor/YankNote/dist/main/action');
const { getProxyDispatcher, newProxyDispatcher } = require('../Vendor/YankNote/dist/main/proxy-dispatcher');
const config = require('../Vendor/YankNote/dist/main/config').default;
require('../Vendor/YankNote/dist/main/proxy');
const { initEnvs } = require('../Vendor/YankNote/dist/main/envs');
require('../Vendor/YankNote/dist/main/i18n');

module.exports = {
  startup,
  startServer: serverMod.default,
  killPtyProcesses: serverMod.killPtyProcesses,
  registerAction,
  getProxyDispatcher,
  newProxyDispatcher,
  config,
  initEnvs,
};
