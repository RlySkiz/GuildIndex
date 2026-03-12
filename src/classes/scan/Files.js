const FileService = require('./Files/FileService');
const output = require('./Files/OutputService');
const finalization = require('./Files/FinalizationService');

class Files {
  constructor() {
    Object.assign(this, FileService, output, finalization);
  }
}

const files = new Files();

module.exports = {
  Files,
  ...files
};
