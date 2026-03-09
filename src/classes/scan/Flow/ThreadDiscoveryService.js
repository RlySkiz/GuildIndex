async function collectThreadsByParent(guild, channels, errors, requestPacer, options = {}, deps = {}) {
  const {
    executeWithRateLimitRetry,
    isThreadCapableParent,
    getOrCreateThreadCollection
  } = deps;

  const parentThreadMap = new Map();
  const onThreadDiscoveryProgress = typeof options.onThreadDiscoveryProgress === 'function'
    ? options.onThreadDiscoveryProgress
    : null;

  try {
    const active = await executeWithRateLimitRetry(
      () => guild.channels.fetchActiveThreads(),
      requestPacer,
      options
    );
    for (const thread of active.threads.values()) {
      if (!thread.parentId) continue;
      const parentCollection = getOrCreateThreadCollection(parentThreadMap, thread.parentId);
      parentCollection.set(thread.id, thread);
    }
  } catch (error) {
    errors.push(`Failed to fetch active threads: ${error.message}`);
  }

  const parents = channels.filter((channel) => channel && isThreadCapableParent(channel));
  let parentsProcessed = 0;
  const totalParents = parents.length;

  for (const parent of parents) {
    if (!parent.threads?.fetchArchived) {
      continue;
    }

    for (const archiveType of ['public', 'private']) {
      try {
        const archived = await executeWithRateLimitRetry(
          () => parent.threads.fetchArchived({ type: archiveType }),
          requestPacer,
          options
        );
        for (const thread of archived.threads.values()) {
          const parentCollection = getOrCreateThreadCollection(parentThreadMap, parent.id);
          parentCollection.set(thread.id, thread);
        }
      } catch (error) {
        errors.push(
          `Failed to fetch ${archiveType} archived threads for #${parent.name}: ${error.message}`
        );
      }
    }

    parentsProcessed += 1;
    if (onThreadDiscoveryProgress) {
      try {
        const totalDiscoveredThreads = [...parentThreadMap.values()]
          .reduce((acc, map) => acc + map.size, 0);
        onThreadDiscoveryProgress({
          processed: parentsProcessed,
          total: totalParents,
          discoveredThreads: totalDiscoveredThreads
        });
      } catch {
      }
    }
  }

  return parentThreadMap;
}

module.exports = {
  collectThreadsByParent
};
