const topEmoji = require('./Top/TopEmojiStatusService');
const topDisplay = require('./Top/TopDisplayConfigService');
const topWrite = require('./Top/TopSnapshotWriteService');
const topBuild = require('./Top/TopSnapshotBuilder');
const topResolution = require('./Top/TopResolutionService');

class Top {
  constructor() {
    Object.assign(this, topEmoji, topDisplay, topWrite, topBuild, topResolution);
  }

  createTopService() {
    return {
      createTopSnapshotWriteService: this.createTopSnapshotWriteService,
      createTopDisplayConfigService: this.createTopDisplayConfigService,
      createTopEmojiStatusService: this.createTopEmojiStatusService
    };
  }
}

const top = new Top();

module.exports = {
  Top,
  ...top
};
