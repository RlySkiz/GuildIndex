function createRunStateService() {
  let allChannels = [];
  let historyBackfillQueue = [];
  let threadMap = new Map();
  let channelsReport = [];
  let channelsDone = 0;
  let historyBackfillChannelsTotal = 0;
  let scopeChannelCreatedAtMs = null;

  return {
    channelState: {
      getAllChannels: () => allChannels,
      setAllChannels: (next) => { allChannels = next; },
      getHistoryBackfillQueue: () => historyBackfillQueue,
      setHistoryBackfillQueue: (next) => { historyBackfillQueue = next; },
      getThreadMap: () => threadMap,
      getChannelsReport: () => channelsReport,
      setChannelsReport: (next) => { channelsReport = next; },
      getChannelsDone: () => channelsDone,
      setChannelsDone: (next) => { channelsDone = next; }
    },
    historyBackfillChannelsState: {
      getTotal: () => historyBackfillChannelsTotal,
      setTotal: (next) => { historyBackfillChannelsTotal = next; }
    },
    scopeState: {
      get scopeChannelCreatedAtMs() { return scopeChannelCreatedAtMs; },
      set scopeChannelCreatedAtMs(next) { scopeChannelCreatedAtMs = next; }
    },
    applyBootstrapResult: (bootstrapResult = {}) => {
      allChannels = bootstrapResult.allChannels || [];
      threadMap = bootstrapResult.threadMap || new Map();
    },
    createHistoryBackfillChannelsTotalState: () => ({
      get value() {
        return historyBackfillChannelsTotal;
      },
      set value(next) {
        historyBackfillChannelsTotal = next;
      }
    }),
    createChannelsDoneState: () => ({
      get value() {
        return channelsDone;
      },
      set value(next) {
        channelsDone = next;
      }
    }),
    applyStartupPhaseResult: (startupPhaseResult = {}) => {
      historyBackfillQueue = startupPhaseResult.historyBackfillQueue || [];
    },
    resetHistoryBackfillProgress: () => {
      channelsReport = [];
      channelsDone = 0;
    }
  };
}

module.exports = {
  createRunStateService
};
