const { Helper } = require('../../../util/Helper');

function createStatusContentBuilder(deps = {}) {
  const {
    formatLocalizedDecimal,
    formatGroupedNumber,
    getTopEmojis,
    getTopPostedLocations,
    getTopReactedMessages,
    parseCustomEmojiToken,
    normalizeAttachmentTotals,
    formatBytes,
    resolvePreferredTopEmojiDisplay,
    formatLocationDisplayName
  } = deps;

function buildStatusContent(params = {}) {
  const {
    guildName,
    guildCreatedAtMs,
    phase,
    startedAt,
    stats,
    channelsDone,
    channelsTotal,
    queueSize,
    liveSentMessages,
    liveMessagesApproximate,
    reportSummary,
    targetRps,
    rateLimitPressurePct,
    explicit429Count,
    retryCount,
    totalRequests,
    retryPendingChannels,
    retryPendingThreads,
    threadsDone,
    threadsTotal,
    threadEstimatedRemaining,
    threadEstimatedTotal,
    suppressTopChannels,
    scopeChannelId,
    scopeCreatedAtMs,
    topIgnoredIds,
    forceCompactMode,
    topCustomEmojiOnly,
    topAmounts,
    topEmojiEntries,
    topLocationEntries,
    topReactedMessageEntries,
    topPosterEntries
  } = params;

  const nowMs = Date.now();
  const startedAtMs = Number.isFinite(Number(startedAt))
    ? Number(startedAt)
    : (Date.parse(String(startedAt || '')) || nowMs);
  const phaseElapsedAtMsRaw = Number(params.phaseElapsedAtMs);
  const phaseElapsedAtMs = Number.isFinite(phaseElapsedAtMsRaw) && phaseElapsedAtMsRaw > 0
    ? phaseElapsedAtMsRaw
    : nowMs;
  const elapsedSeconds = Math.max(1, Math.floor((Math.max(phaseElapsedAtMs, startedAtMs) - startedAtMs) / 1000));
  const elapsedMinutes = Math.max(1 / 60, elapsedSeconds / 60);
  const nowEpochSeconds = Math.floor(nowMs / 1000);
  const liveMessagesDisplay = Math.max(0, Number(liveSentMessages ?? queueSize ?? 0));
  const liveMessagesPlus = liveMessagesApproximate ? '+' : '';
  const appendCharCounter = (text, maxChars = 2000) => {
    const totalLabel = new Intl.NumberFormat('de-DE').format(maxChars);
    let counter = '(0/2.000)';

    const withCounter = (sourceText, counterText) => {
      const lines = String(sourceText || '').split('\n');
      const lastLine = String(lines[lines.length - 1] || '').trim();
      if (/^_Last updated: .*_$/.test(lastLine)) {
        return [...lines.slice(0, -1), counterText, lines[lines.length - 1]].join('\n');
      }
      return `${sourceText}\n${counterText}`;
    };

    for (let index = 0; index < 6; index += 1) {
      const candidate = withCounter(text, counter);
      const next = `(${new Intl.NumberFormat('de-DE').format(candidate.length)}/${totalLabel})`;
      if (next === counter) {
        return candidate;
      }
      counter = next;
    }

    return withCounter(text, counter);
  };
  const normalizedPhase = String(phase || '').trim();
  const isIdlePhase = normalizedPhase.toLowerCase() === 'idle' || normalizedPhase.toLowerCase().startsWith('idle -');
  const phaseLabel = isIdlePhase
    ? `Idle - Reached after ${Helper.formatElapsedDuration(elapsedSeconds)}`
    : normalizedPhase;
  const compactPhaseLabel = (() => {
    const lowered = normalizedPhase.toLowerCase();

    if (!normalizedPhase) {
      return 'Running';
    }

    if (isIdlePhase) {
      return `Idle (${Helper.formatElapsedDuration(elapsedSeconds)})`;
    }

    if (lowered.startsWith('initializing')) {
      const detail = normalizedPhase.includes('-')
        ? normalizedPhase.split('-').slice(1).join('-').trim()
        : '';
      if (!detail) {
        return 'Init';
      }
      return `Init - ${detail}`;
    }

    if (lowered.includes('history backfill')) {
      const coverageMatch = /history\s+(\d+(?:\.\d+)?)%/i.exec(normalizedPhase);
      if (coverageMatch) {
        return `Backfill (${coverageMatch[1]}%)`;
      }

      const channelMatch = /<#(\d+)>/.exec(normalizedPhase);
      if (channelMatch) {
        return `Backfill <#${channelMatch[1]}>`;
      }

      return 'Backfill';
    }

    if (lowered.includes('retry round')) {
      const roundMatch = /retry round\s+(\d+)/i.exec(normalizedPhase);
      return roundMatch ? `Retry #${roundMatch[1]}` : 'Retry';
    }

    if (lowered.includes('live catch-up')) {
      return 'Catch-up';
    }

    if (lowered.includes('stopping')) {
      return 'Stopping';
    }

    if (lowered === 'stopped') {
      return 'Stopped';
    }

    if (phaseLabel.length > 56) {
      return `${phaseLabel.slice(0, 55)}…`;
    }

    return phaseLabel;
  })();
  let checkpointScanned = 0;
  if (params.store && typeof params.store.getState === 'function') {
    const checkpoints = params.store.getCheckpoints();
    for (const cp of Object.values(checkpoints)) {
      checkpointScanned += Number(cp.messageCount || 0);
    }
  }
  const statsScanned = Number(stats.historyMessagesScanned || 0) + Number(stats.liveMessagesApplied || 0);
  const runScanned = Math.max(0, Math.max(checkpointScanned, statsScanned));
  const rate = formatLocalizedDecimal(runScanned / elapsedSeconds, 0);
  const channelsDoneNumeric = Math.max(0, Number(channelsDone ?? 0));
  const channelsDoneLabel = formatGroupedNumber(channelsDoneNumeric);
  const channelsTotalLabel = channelsTotal == null || Number.isNaN(Number(channelsTotal))
    ? '?'
    : formatGroupedNumber(Math.max(0, Number(channelsTotal)));
  const threadsDoneNumeric = Math.max(
    0,
    Number(threadsDone != null ? threadsDone : (reportSummary?.threadCount || 0))
  );
  const threadsDoneLabel = formatGroupedNumber(threadsDoneNumeric);
  const threadsTotalNumeric = Math.max(0, Number(threadsTotal || 0));
  const threadsTotalLabel = formatGroupedNumber(threadsTotalNumeric);
  const showThreadProgress = Number.isFinite(threadsTotalNumeric) && threadsTotalNumeric > 0;
  const allTopEmojis = Array.isArray(topEmojiEntries) ? topEmojiEntries : getTopEmojis(stats, 20);
  const topEmojis = allTopEmojis.filter((entry) => {
    if (!topCustomEmojiOnly) {
      return true;
    }

    const displayToken = String(entry?.display || entry?.emoji || '').trim();
    return Boolean(parseCustomEmojiToken(displayToken));
  });
  const topIgnoreSet = topIgnoredIds instanceof Set
    ? topIgnoredIds
    : new Set((Array.isArray(topIgnoredIds) ? topIgnoredIds : []).map((id) => String(id)));
  const allTopLocations = Array.isArray(topLocationEntries) ? topLocationEntries : getTopPostedLocations(stats, 10);
  const allTopReactedMessages = Array.isArray(topReactedMessageEntries)
    ? topReactedMessageEntries
    : getTopReactedMessages(stats, 10);
  const topLocations = allTopLocations.filter((entry) => {
    const locationId = String(entry?.locationId || '').trim();
    const parentId = String(entry?.parentId || '').trim();
    return !topIgnoreSet.has(locationId) && !topIgnoreSet.has(parentId);
  });
  const topReactedMessages = allTopReactedMessages.filter((entry) => {
    const channelId = String(entry?.channelId || '').trim();
    const parentId = String(entry?.parentId || '').trim();
    return !topIgnoreSet.has(channelId) && !topIgnoreSet.has(parentId);
  });
  const trimText = (value, max = 64) => {
    const text = String(value || '');
    if (text.length <= max) {
      return text;
    }
    return `${text.slice(0, Math.max(0, max - 1))}…`;
  };
  const pressureValue = Number(rateLimitPressurePct);
  const pressureLevel = Number.isFinite(pressureValue)
    ? (pressureValue >= 20 ? 'high' : pressureValue >= 10 ? 'moderate' : 'low')
    : null;
  const maxDisplayRps = Math.max(1, Number(params.maxDynamicRps || 40));
  const createdOnSourceMs = Number.isFinite(Number(scopeCreatedAtMs)) && Number(scopeCreatedAtMs) > 0
    ? Number(scopeCreatedAtMs)
    : Number(guildCreatedAtMs);
  const createdOnLabel = Number.isFinite(Number(createdOnSourceMs)) && Number(createdOnSourceMs) > 0
    ? `<t:${Math.floor(Number(createdOnSourceMs) / 1000)}:F> | <t:${Math.floor(Number(createdOnSourceMs) / 1000)}:R>`
    : null;
  const estimatedSizeBytes = Number(reportSummary?.totalEstimatedBytes || 0);
  const dynamicEstimatedSizeBytes = Math.max(0, Number(stats?.totalEstimatedBytes || 0));
  const payloadEstimateBytes = Math.max(0, Number(stats?.apiPayloadBytes || 0));
  const reactionEmojiCount = Math.max(0, Number(stats?.reactionEmojiCount || 0));
  const uniqueEmojiCount = Math.max(0, Number(stats?.uniqueEmojiCount || 0));
  const emojiStorageBytes = Math.max(0, Number(stats?.uniqueEmojiAssetBytes || 0));
  const normalizedAttachmentTotals = normalizeAttachmentTotals(stats);
  const displayAttachmentCount = Number(normalizedAttachmentTotals.attachmentCount || 0) > 0
    ? Math.max(0, Number(normalizedAttachmentTotals.attachmentCount || 0))
    : Math.max(0, Number(stats?.attachmentCount || 0));
  const displayAttachmentBytes = Number(normalizedAttachmentTotals.attachmentBytes || 0) > 0
    ? Math.max(0, Number(normalizedAttachmentTotals.attachmentBytes || 0))
    : Math.max(0, Number(stats?.attachmentBytes || 0));
  const referenceStorageEstimateBytes =
    payloadEstimateBytes +
    displayAttachmentBytes +
    emojiStorageBytes;
  const effectiveEstimatedSizeBytes = Math.max(estimatedSizeBytes, dynamicEstimatedSizeBytes, referenceStorageEstimateBytes);
  const creationAgeDays = Number.isFinite(Number(createdOnSourceMs)) && Number(createdOnSourceMs) > 0
    ? Math.max(1 / 24, (Date.now() - Number(createdOnSourceMs)) / 86_400_000)
    : null;
  const totalMessagesForDisplay = Math.max(0, Number(runScanned || 0));
  const messagesPerDaySinceCreation = creationAgeDays
    ? (totalMessagesForDisplay / creationAgeDays)
    : null;
  const avgMbPerDay = creationAgeDays ? (effectiveEstimatedSizeBytes / (1024 * 1024)) / creationAgeDays : null;
  const avgGbPerWeek = creationAgeDays ? ((effectiveEstimatedSizeBytes / (1024 * 1024 * 1024)) / (creationAgeDays / 7)) : null;
  const showEstimatedSize = Boolean(reportSummary) || effectiveEstimatedSizeBytes > 0;
  const estimatedSizeLine = showEstimatedSize
    ? `**Total Est. Size:** ${formatBytes(effectiveEstimatedSizeBytes)}` +
      (creationAgeDays
        ? ` (${formatLocalizedDecimal(avgMbPerDay, 1)} mb/day | ${formatLocalizedDecimal(avgGbPerWeek, 2)} gb/week)`
        : '')
    : null;
  const compactEstimatedSizeLine = showEstimatedSize
    ? `**Total Est. Size:** ${formatBytes(effectiveEstimatedSizeBytes)}`
    : null;
  const normalizeTopAmount = (value, fallback) => {
    const parsed = Math.floor(Number(value));
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return Math.max(1, Math.min(100, parsed));
  };
  const resolvedTopAmounts = {
    emoji: normalizeTopAmount(topAmounts?.emoji, 10),
    channel: normalizeTopAmount(topAmounts?.channel, 5),
    reacts: normalizeTopAmount(topAmounts?.reacts, 3),
    member: normalizeTopAmount(topAmounts?.member, 5)
  };

  const detailedAttachmentLines = [
    `- Emoji: ${formatGroupedNumber(stats.emojiCount)} | + ${formatGroupedNumber(reactionEmojiCount)} Reacts | ${formatGroupedNumber(uniqueEmojiCount)} Unique (${formatBytes(emojiStorageBytes)})`,
    `**API Payload (Message Source .json):** ${formatBytes(payloadEstimateBytes)}`,
    `**Attachments:** ${formatGroupedNumber(displayAttachmentCount)} (${formatBytes(displayAttachmentBytes)})`,
    `- Images: ${formatGroupedNumber(stats.attachmentImageCount)} (${formatBytes(stats.attachmentImageBytes)})`,
    `- Videos: ${formatGroupedNumber(stats.attachmentVideoCount)} (${formatBytes(stats.attachmentVideoBytes)})`,
    `- GIFs: ${formatGroupedNumber(stats.gifCount)} (${formatBytes(stats.gifBytes)})`,
    `- Stickers: ${formatGroupedNumber(stats.stickerCount)} (${formatBytes(stats.stickerBytes)})`,
    `- Other: ${formatGroupedNumber(stats.attachmentOtherCount)} (${formatBytes(stats.attachmentOtherBytes)})`
  ];

  const compactAttachmentLines = [
    `- Emoji: ${formatGroupedNumber(stats.emojiCount)} | +${formatGroupedNumber(reactionEmojiCount)}r | ${formatGroupedNumber(uniqueEmojiCount)}u (${formatBytes(emojiStorageBytes)})`,
    `**API Payload (Message Source .json):** ${formatBytes(payloadEstimateBytes)}`,
    `**Attachments:** ${formatGroupedNumber(displayAttachmentCount)} (${formatBytes(displayAttachmentBytes)})`,
    `- Image: ${formatGroupedNumber(stats.attachmentImageCount)} (${formatBytes(stats.attachmentImageBytes)}) | Video: ${formatGroupedNumber(stats.attachmentVideoCount)} (${formatBytes(stats.attachmentVideoBytes)})`,
    `- GIF: ${formatGroupedNumber(stats.gifCount)} (${formatBytes(stats.gifBytes)}) | Sticker: ${formatGroupedNumber(stats.stickerCount)} (${formatBytes(stats.stickerBytes)})`,
    `- Other: ${formatGroupedNumber(stats.attachmentOtherCount)} (${formatBytes(stats.attachmentOtherBytes)})`
  ];

  const statusTopEmojis = topEmojis.slice(0, resolvedTopAmounts.emoji);
  const statusTopLocations = topLocations.slice(0, resolvedTopAmounts.channel);
  const statusTopReacted = topReactedMessages.slice(0, resolvedTopAmounts.reacts);
  const statusTopPosters = Array.isArray(topPosterEntries) ? topPosterEntries.slice(0, resolvedTopAmounts.member) : [];
  const formatStatusEmojiLine = (entry = {}, index = 0, labelMax = 48) => {
    const rawLabel = resolvePreferredTopEmojiDisplay(entry);
    const label = trimText(rawLabel, labelMax);
    const suffix = entry.postable === false ? ' (not postable by bot)' : '';
    return `${index + 1}. ${label} — ${formatGroupedNumber(entry.count)}${suffix}`;
  };
  const formatLocationRef = (entry = {}) => {
    const id = String(entry.locationId || '').trim();
    if (id) {
      return `<#${id}>`;
    }
    return trimText(formatLocationDisplayName(entry), 54);
  };

  const topEmojiLineItems = statusTopEmojis.length
    ? statusTopEmojis.map((entry, index) => formatStatusEmojiLine(entry, index, 48))
    : [topCustomEmojiOnly ? 'No custom emoji observed yet.' : 'No emoji observed yet.'];
  const topLocationLineItems = statusTopLocations.length
    ? statusTopLocations.map((entry, index) => (
      `${index + 1}. ${formatLocationRef(entry)} - ${formatGroupedNumber(entry.messageCount)} msg - ${formatGroupedNumber(entry.emojiCount)} emoji - ${formatGroupedNumber(entry.gifCount || 0)} gif`
    ))
    : ['No channels/threads observed yet.'];
  const topReactedLineItems = statusTopReacted.length
    ? statusTopReacted.map((entry, index) => (
      `${index + 1}. ${entry.messageUrl ? `${entry.messageUrl}` : `message:${entry.messageId || 'unknown'}`} - ${formatGroupedNumber(entry.reactionCount)} reactions`
    ))
    : ['No reacted messages observed yet.'];
  const topPosterLineItems = statusTopPosters.length
    ? statusTopPosters.map((entry, index) => (
      `${index + 1}. ${String(entry?.display || entry?.userTag || entry?.userId || 'unknown-user')} - ${formatGroupedNumber(entry?.messageCount || 0)} messages`
    ))
    : [];

  const scopedChannelId = String(scopeChannelId || '').trim();
  const titleLine = scopedChannelId
    ? `# Discord Scan Status - <#${scopedChannelId}>`
    : '# Discord Scan Status';

  const baseHeaderLines = [
    titleLine,
    createdOnLabel ? `(created: ${createdOnLabel})` : null,
    `**Phase:** ${phaseLabel}`,
    targetRps
      ? `**Speed:** ${formatLocalizedDecimal(targetRps, 0)} req/sec` +
        (pressureLevel
          ? ` (${formatLocalizedDecimal(pressureValue, 0)}% Throttle)`
          : '')
      : null,
    showThreadProgress
      ? `**Progress:** Channels (${channelsDoneLabel}/${channelsTotalLabel}) - Threads (${threadsDoneLabel}/${threadsTotalLabel})`
      : `**Progress:** Channels (${channelsDoneLabel}/${channelsTotalLabel})`,
    `**Messages:** ${formatGroupedNumber(totalMessagesForDisplay)} | ${rate}/sec scanned | ` +
      `${messagesPerDaySinceCreation != null ? formatLocalizedDecimal(messagesPerDaySinceCreation, 1) : '0,0'}/day posted by members`,
    `**New Live Messages:** ${formatGroupedNumber(liveMessagesDisplay)}${liveMessagesPlus}`
  ].filter(Boolean);

  const compactHeaderLines = [
    titleLine,
    `**Phase:** ${compactPhaseLabel}`,
    targetRps
      ? `**Speed:** ${formatLocalizedDecimal(targetRps, 0)}/${formatGroupedNumber(maxDisplayRps)}` +
        (Number.isFinite(pressureValue)
          ? ` (${formatLocalizedDecimal(pressureValue, 0)}% throttle)`
          : '')
      : null,
    showThreadProgress
      ? `**Progress:** Channel ${channelsDoneLabel}/${channelsTotalLabel} - Thread ${threadsDoneLabel}/${threadsTotalLabel}`
      : `**Progress:** Channel ${channelsDoneLabel}/${channelsTotalLabel}`,
    `**Messages:** ${formatGroupedNumber(totalMessagesForDisplay)} | ${rate}/sec scanned | ` +
      `${messagesPerDaySinceCreation != null ? formatLocalizedDecimal(messagesPerDaySinceCreation, 1) : '0,0'}/day posted by members`,
    `**New Live Messages:** ${formatGroupedNumber(liveMessagesDisplay)}${liveMessagesPlus}`
  ].filter(Boolean);

  const baseFooterLines = [
    estimatedSizeLine
  ].filter(Boolean);
  const compactFooterLines = [
    compactEstimatedSizeLine
  ].filter(Boolean);

  const renderStatus = (headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines) => {
    const sections = [
      '',
      `### Top ${resolvedTopAmounts.emoji} Emojis`,
      ...emojiLines,
      '',
      `### Top ${resolvedTopAmounts.channel} Channels`,
      ...(suppressTopChannels ? ['Hidden while channel-only mode is active.'] : channelLines),
      '',
      `### Top ${resolvedTopAmounts.reacts} Reacted Messages`,
      ...topReactedLineItems
    ];

    if (posterLines.length) {
      sections.push('', `### Top ${resolvedTopAmounts.member} Posters`, ...posterLines);
    }

    sections.push('', `_Last updated: <t:${nowEpochSeconds}:F> | <t:${nowEpochSeconds}:R>_`);
    return appendCharCounter([
      ...headerLines,
      ...attachmentLines,
      ...footerLines,
      ...sections
    ].join('\n'));
  };

  const useCompactMode = Boolean(forceCompactMode);
  let headerLines = useCompactMode ? [...compactHeaderLines] : [...baseHeaderLines];
  let emojiLines = [...topEmojiLineItems];
  let channelLines = [...topLocationLineItems];
  let posterLines = [...topPosterLineItems];
  let attachmentLines = useCompactMode ? [...compactAttachmentLines] : [...detailedAttachmentLines];
  let footerLines = useCompactMode ? [...compactFooterLines] : [...baseFooterLines];
  let content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  const maxStatusChars = 2000;

  if (content.length > maxStatusChars) {
    headerLines = [...compactHeaderLines];
    attachmentLines = [...compactAttachmentLines];
    footerLines = [...compactFooterLines];
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  while (content.length > maxStatusChars && posterLines.length > 0) {
    posterLines.pop();
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  while (content.length > maxStatusChars && emojiLines.length > 1) {
    emojiLines.pop();
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  while (content.length > maxStatusChars && channelLines.length > 1) {
    channelLines.pop();
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  if (content.length <= maxStatusChars) {
    return content;
  }

  return `${content.slice(0, Math.max(0, maxStatusChars - 3))}...`;
}


  return {
    buildStatusContent
  };
}

module.exports = {
  createStatusContentBuilder
};
