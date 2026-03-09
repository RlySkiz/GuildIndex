const controlStore = require('./Services/Control/ControlStore');
const persistentStore = require('./Services/Persistent/PersistentStore');
const messageShardStore = require('./Services/Message/MessageShardStore');

class Storage {
  constructor() {
    this.ControlStore = controlStore.ControlStore;
    this.PersistentScanStore = persistentStore.PersistentScanStore;
    this.defaultControlState = controlStore.defaultControlState;
    this.defaultChannelUpdatesState = controlStore.defaultChannelUpdatesState;
    this.createDefaultState = persistentStore.createDefaultState;
    Object.assign(this, messageShardStore);
  }
}

const storage = new Storage();

module.exports = {
  Storage,
  ...storage
};
