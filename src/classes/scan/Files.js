const FileService = require('./Files/FileService');
const output = require('./Files/OutputService');
const finalization = require('./Files/FinalizationService');

class Files {
  constructor() {
    this.FileService = FileService;
    Object.assign(this, output, finalization);
    this.createOutputService = output.createOutputService;
    this.finalizeRun = finalization.finalizeScanRun;
  }
}

const files = new Files();

module.exports = {
  Files,
  ...files
};
