(function() {
  'use strict';

  if (window.__tronclassPlusPlusVideoBridge) return;
  window.__tronclassPlusPlusVideoBridge = true;
  try {
    if (document.documentElement) {
      document.documentElement.setAttribute('data-tronclass-plus-plus-bridge', '1');
    }
  } catch {}

  const STORAGE_KEY = 'tronclass_plus_plus_video_options';
  const SOURCE_IN = 'tronclass-plus-plus-content';
  const SOURCE_OUT = 'tronclass-plus-plus-video-bridge';

  const options = loadOptions();
  const patchedVideos = new WeakMap();
  const patchedPlayers = new WeakMap();
  const observedVideos = new WeakSet();
  const observedPlayers = new WeakSet();
  const patchedMediaPrototypes = [];
  const networkActivities = new Map();
  const activityInfoRequests = new Map();
  const courseActivities = new Map();
  const courseActivityRequests = new Map();
  const activityReadStatuses = new Map();
  const activityReadRequests = new Map();
  const pendingResumeClicks = new WeakMap();

  let scanTimer = null;
  let navigateDelayTimer = null;
  let navigateTimer = null;
  let navigateOverlay = null;
  let cancelledAutoNavigateKey = null;
  let activityKey = null;
  let activityFirstSeenAt = 0;
  let activityHasSeenVideo = false;
  let initialReadCheckedActivityId = null;
  let lastResumeClickAt = 0;
  let userActivated = false;
  let userActivationRequired = false;
  let activationTip = null;
  let lastHandledLocation = '';

  const ENDING_TOLERANCE_SECONDS = 0.75;
  const UNPLAYED_SEEK_TOLERANCE_SECONDS = 0.5;
  const ACTIVATION_TIP_DELAY_MS = 200;
  const NON_VIDEO_SKIP_DELAY_MS = 2500;
  const UNKNOWN_ACTIVITY_SKIP_DELAY_MS = 9000;
  const AUTO_NAVIGATE_COUNTDOWN_SECONDS = 5;
  const RESUME_CLICK_COOLDOWN_MS = 350;

  function loadOptions() {
    try {
      return Object.assign({
        antiPause: false,
        autoNavigate: false
      }, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
    } catch {
      return {
        antiPause: false,
        autoNavigate: false
      };
    }
  }

  function saveOptions() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(options));
    } catch {}
  }

  function getRequestUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function normalizeActivityId(value) {
    if (value === null || value === undefined) return null;
    const text = String(value);
    return /^\d+$/.test(text) ? text : null;
  }

  function normalizeActivity(activity) {
    if (!activity || typeof activity !== 'object') return null;

    const id = normalizeActivityId(
      activity.referrerId ||
      activity.referrer_id ||
      activity.activity_id ||
      activity.activityId ||
      activity.id
    );
    if (!id) return null;

    const type = String(activity.type || activity.activity_type || activity.activityType || '');
    const title = activity.title || activity.name || activity.display_name || activity.displayName || '';
    const url = activity.url || activity.href || '';
    const sort = Number(activity.sort ?? activity.activity_sort ?? activity.activitySort ?? 0);
    const syllabusSort = Number(activity.syllabus_sort ?? activity.syllabusSort ?? 0);
    const moduleSort = Number(activity.module_sort ?? activity.moduleSort ?? 0);

    if (!type && !url && !title) return null;

    return {
      id,
      type,
      title,
      url,
      sort: Number.isFinite(sort) ? sort : 0,
      syllabusSort: Number.isFinite(syllabusSort) ? syllabusSort : 0,
      moduleSort: Number.isFinite(moduleSort) ? moduleSort : 0
    };
  }

  function rememberActivity(activity) {
    const normalized = normalizeActivity(activity);
    if (!normalized) return;

    const existing = networkActivities.get(normalized.id) || {};
    networkActivities.set(normalized.id, Object.assign(existing, normalized));
  }

  function harvestActivities(value, depth, seen) {
    if (!value || depth > 6) return;
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);

    if (Array.isArray(value)) {
      value.forEach((item) => harvestActivities(item, depth + 1, seen));
      return;
    }

    rememberActivity(value);
    Object.keys(value).forEach((key) => {
      if (/activities|activity|modules|syllabuses|course|items|children|data|value/i.test(key)) {
        harvestActivities(value[key], depth + 1, seen);
      }
    });
  }

  function harvestKnownGlobals() {
    [
      window.globalData,
      window.__INITIAL_STATE__,
      window.__NUXT__,
      window.__APP_DATA__,
      window.course,
      window.activity,
      window.modules
    ].forEach((value) => harvestActivities(value, 0, new WeakSet()));
  }

  function captureActivityPayload(data) {
    try {
      harvestActivities(data, 0, new WeakSet());
    } catch {}
  }

  function getCurrentActivity() {
    harvestKnownGlobals();
    const currentActivityId = extractActivityIdFromUrl(window.location.href);
    return currentActivityId ? networkActivities.get(currentActivityId) || null : null;
  }

  function getCurrentActivityKind() {
    const activity = getCurrentActivity();
    if (!activity || !activity.type) return 'unknown';
    return isVideoActivity(activity) ? 'video' : 'nonVideo';
  }

  function requestCurrentActivityInfo(activityId) {
    if (!activityId || networkActivities.has(activityId) || activityInfoRequests.has(activityId)) return;

    try {
      const url = new URL(`/api/activities/${activityId}`, window.location.origin).href;
      const request = window.fetch(url, {
        credentials: 'include',
        cache: 'no-store'
      })
        .then((response) => (response && response.ok ? response.clone().json() : null))
        .then((data) => {
          if (data) captureActivityPayload(data);
        })
        .catch(() => {})
        .finally(() => {
          activityInfoRequests.delete(activityId);
        });
      activityInfoRequests.set(activityId, request);
    } catch {}
  }

  function normalizeActivityReadStatus(payload) {
    const data = payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object'
      ? payload.data
      : payload;
    if (!data || typeof data !== 'object') return null;

    const completeness = Number(data.completeness);
    const end = Number(data.end);
    const ranges = Array.isArray(data.ranges)
      ? data.ranges
        .map((range) => {
          if (!Array.isArray(range) || range.length < 2) return null;
          const start = Number(range[0]);
          const finish = Number(range[1]);
          if (!Number.isFinite(start) || !Number.isFinite(finish)) return null;
          return [Math.max(0, start), Math.max(0, finish)];
        })
        .filter(Boolean)
      : [];

    return {
      completeness: Number.isFinite(completeness) ? completeness : 0,
      end: Number.isFinite(end) && end > 0 ? end : 0,
      ranges
    };
  }

  function isActivityReadComplete(status) {
    return !!status && Number(status.completeness) === 100;
  }

  function getFirstUnplayedTime(status) {
    if (!status) return null;
    if (!status.ranges.length) return 0;

    const ranges = status.ranges
      .slice()
      .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    let cursor = 0;

    for (const [start, finish] of ranges) {
      if (finish <= cursor + UNPLAYED_SEEK_TOLERANCE_SECONDS) continue;
      if (start > cursor + UNPLAYED_SEEK_TOLERANCE_SECONDS) return cursor;
      cursor = Math.max(cursor, finish);
    }

    if (status.end > 0 && cursor < status.end - UNPLAYED_SEEK_TOLERANCE_SECONDS) {
      return cursor;
    }

    return null;
  }

  function requestActivityReadStatus(activityId, force) {
    if (!activityId) return Promise.resolve(null);
    if (!force && activityReadStatuses.has(activityId)) {
      return Promise.resolve(activityReadStatuses.get(activityId));
    }
    if (activityReadRequests.has(activityId)) return activityReadRequests.get(activityId);

    let url;
    try {
      url = new URL('/api/course/activities-read/' + activityId, window.location.origin).href;
    } catch {
      return Promise.resolve(null);
    }

    const request = window.fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: '{}',
      credentials: 'include',
      cache: 'no-store'
    })
      .then((response) => (response && response.ok ? response.clone().json() : null))
      .then((payload) => {
        const status = normalizeActivityReadStatus(payload);
        if (status) activityReadStatuses.set(activityId, status);
        return status;
      })
      .catch(() => null)
      .finally(() => {
        activityReadRequests.delete(activityId);
      });

    activityReadRequests.set(activityId, request);
    return request;
  }

  function getNetworkActivityList(currentActivityId) {
    const activities = Array.from(networkActivities.values())
      .filter((activity) => activity.id)
      .sort((left, right) => (
        left.moduleSort - right.moduleSort ||
        left.syllabusSort - right.syllabusSort ||
        left.sort - right.sort ||
        Number(left.id) - Number(right.id)
      ));

    return activities.some((activity) => activity.id === currentActivityId) ? activities : [];
  }

  function getAccessibleDocuments() {
    const documents = [];
    const seen = new Set();

    function collect(doc) {
      if (!doc || seen.has(doc)) return;
      seen.add(doc);
      documents.push(doc);

      Array.from(doc.querySelectorAll('iframe, frame')).forEach((frame) => {
        try {
          collect(frame.contentDocument || (frame.contentWindow && frame.contentWindow.document));
        } catch {}
      });
    }

    collect(document);
    return documents;
  }

  function getVideos() {
    const videos = [];
    const seen = new Set();

    function addVideo(video) {
      if (!video || seen.has(video)) return;
      seen.add(video);
      videos.push(video);
    }

    getAccessibleDocuments().forEach((doc) => {
      try {
        Array.from(doc.getElementsByTagName('video')).forEach(addVideo);
      } catch {}

      try {
        Array.from((doc.body || doc).getElementsByTagName('video')).forEach(addVideo);
      } catch {}

      try {
        Array.from(doc.querySelectorAll('video, .video-js video, .vjs-tech')).forEach(addVideo);
      } catch {}
    });

    return videos;
  }

  function getRawVideoCounts() {
    const counts = {
      tag: 0,
      bodyTag: 0,
      query: 0
    };

    getAccessibleDocuments().forEach((doc) => {
      try {
        counts.tag += doc.getElementsByTagName('video').length;
      } catch {}

      try {
        counts.bodyTag += (doc.body || doc).getElementsByTagName('video').length;
      } catch {}

      try {
        counts.query += doc.querySelectorAll('video').length;
      } catch {}
    });

    return counts;
  }

  function getPlayers() {
    const players = [];
    getAccessibleDocuments().forEach((doc) => {
      try {
        const win = doc.defaultView;
        if (!win || !win.videojs || !win.videojs.players) return;
        Object.keys(win.videojs.players).forEach((key) => {
          if (win.videojs.players[key]) {
            players.push(win.videojs.players[key]);
          }
        });
      } catch {}
    });
    return players;
  }

  function isMediaEnded(media) {
    if (!media) return false;
    const duration = Number(media.duration);
    const currentTime = Number(media.currentTime);
    return !!media.ended || (
      Number.isFinite(duration) &&
      duration > 0 &&
      Number.isFinite(currentTime) &&
      currentTime >= duration - ENDING_TOLERANCE_SECONDS
    );
  }

  function getAutoNavigateKey() {
    return extractActivityIdFromUrl(window.location.href) || window.location.href;
  }

  function isDomReady() {
    return document.readyState === 'interactive' || document.readyState === 'complete';
  }

  function getActiveRenderedActivityRow() {
    const selectors = [
      'li.activity.active',
      '.activity.active[ng-repeat*="activity"]',
      '.activity.active'
    ];

    for (const doc of getAccessibleDocuments()) {
      for (const selector of selectors) {
        const active = doc.querySelector(selector);
        if (active) return active;
      }
    }

    return null;
  }

  function isActivityDomReady() {
    if (!isDomReady() || !document.body) return false;

    const currentActivityId = extractActivityIdFromUrl(window.location.href);
    if (!currentActivityId) return true;

    return !!(
      getActiveRenderedActivityRow() ||
      document.querySelector('.module-list, .activity-list, li.activity, [ng-repeat*="activity"]')
    );
  }

  function getCurrentRenderedActivityText() {
    try {
      return (getActiveRenderedActivityRow()?.textContent || '').replace(/\s+/g, ' ').trim();
    } catch {
      return '';
    }
  }

  function isExplicitNonVideoActivityText(text) {
    return /课件|作业|测试|测验|练习|知识图谱|图谱|问卷|讨论|文档|资料|附件|考试|PPT|PDF/i.test(text || '');
  }

  function isPlayerEnded(player) {
    try {
      if (typeof player.ended === 'function' && player.ended()) return true;
    } catch {}

    try {
      const duration = Number(typeof player.duration === 'function' ? player.duration() : player.duration);
      const currentTime = Number(typeof player.currentTime === 'function' ? player.currentTime() : player.currentTime);
      return Number.isFinite(duration) &&
        duration > 0 &&
        Number.isFinite(currentTime) &&
        currentTime >= duration - ENDING_TOLERANCE_SECONDS;
    } catch {
      return false;
    }
  }

  function isPlayerPaused(player) {
    try {
      if (typeof player.paused === 'function') return !!player.paused();
      return !!player.paused;
    } catch {
      return false;
    }
  }

  function shouldBlockPause(target) {
    return options.antiPause && !isMediaEnded(target);
  }

  function shouldBlockPlayerPause(player) {
    return options.antiPause && !isPlayerEnded(player);
  }

  function isResumeTargetPaused(target) {
    if (!target) return false;
    if (target.nodeType === 1 && typeof target.paused === 'boolean') {
      return target.paused && !isMediaEnded(target);
    }
    return isPlayerPaused(target) && !isPlayerEnded(target);
  }

  function getPlayerElementFromVideo(video) {
    return video && video.closest && video.closest('#video, .video-player, [id^="wg-video-player-"], .video-js');
  }

  function getPlayerElementFromPlayer(player) {
    try {
      if (typeof player.el === 'function') return player.el();
      if (player.el) return player.el;
    } catch {}

    try {
      if (typeof player.tech === 'function') {
        const tech = player.tech();
        if (tech && typeof tech.el === 'function') {
          return getPlayerElementFromVideo(tech.el()) || tech.el();
        }
      }
    } catch {}

    return null;
  }

  function findPlayButton(root) {
    const doc = root && root.ownerDocument ? root.ownerDocument : document;
    const scope = root || doc;
    const selector = [
      'button.mvp-toggle-play[aria-label="播放"]',
      'button.mvp-toggle-play[aria-label*="播放"]',
      'button.mvp-toggle-play'
    ].join(',');

    try {
      const scopedButton = scope.querySelector(selector);
      if (scopedButton && isVisible(scopedButton)) return scopedButton;
    } catch {}

    try {
      const pageButton = doc.querySelector(`#video ${selector}, .video-player ${selector}`);
      if (pageButton && isVisible(pageButton)) return pageButton;
    } catch {}

    return null;
  }

  function isAutoplayBlockedError(error) {
    const name = error && error.name ? String(error.name) : '';
    const message = error && error.message ? String(error.message) : String(error || '');
    return name === 'NotAllowedError' || /play\(\) failed because the user didn't interact/i.test(message);
  }

  function showUserActivationTip() {
    userActivationRequired = true;
    if (userActivated || activationTip || !document.body) return;

    window.setTimeout(() => {
      if (userActivated || activationTip || !document.body) return;

      const tip = document.createElement('div');
      tip.className = 'tronclass-plus-plus-activation-tip';
      tip.style.cssText = [
        'position:fixed',
        'left:50%',
        'top:50%',
        'transform:translate(-50%, -50%)',
        'z-index:2147483647',
        'padding:12px 22px',
        'border-radius:8px',
        'background:#1fb6bf',
        'color:#fff',
        'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Arial,sans-serif',
        'font-size:14px',
        'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
        'cursor:pointer',
        'user-select:none'
      ].join(';');
      tip.textContent = '点击页面任意处以启用自动播放';
      tip.addEventListener('click', onUserActivate, true);
      document.body.appendChild(tip);
      activationTip = tip;
    }, ACTIVATION_TIP_DELAY_MS);
  }

  function hideUserActivationTip() {
    if (activationTip) {
      try { activationTip.remove(); } catch {}
      activationTip = null;
    }
  }

  function retryPausedPlayback() {
    try {
      getVideos().forEach((video) => {
        if (video.paused && !isMediaEnded(video)) resumeByUserLikeClick(video);
      });
      getPlayers().forEach((player) => {
        if (isPlayerPaused(player) && !isPlayerEnded(player)) resumeByUserLikeClick(player);
      });
    } catch {}
  }

  function onUserActivate() {
    if (userActivated) return;
    userActivated = true;
    userActivationRequired = false;
    try { document.removeEventListener('click', onUserActivate, true); } catch {}
    try { document.removeEventListener('keydown', onUserActivate, true); } catch {}
    hideUserActivationTip();
    retryPausedPlayback();
  }

  function clickPlayControl(target) {
    const root = target && target.nodeType === 1
      ? getPlayerElementFromVideo(target)
      : getPlayerElementFromPlayer(target);
    const button = findPlayButton(root);
    if (button && clickElement(button)) return true;

    if (target && target.nodeType === 1 && typeof target.play === 'function') {
      try {
        const result = target.play();
        if (result && typeof result.catch === 'function') {
          result.catch((error) => {
            if (isAutoplayBlockedError(error)) showUserActivationTip();
          });
        }
        return true;
      } catch (error) {
        if (isAutoplayBlockedError(error)) showUserActivationTip();
      }
    }

    return false;
  }

  function resumeByUserLikeClick(target) {
    if (userActivationRequired && !userActivated) {
      showUserActivationTip();
      return;
    }

    const now = Date.now();
    if (now - lastResumeClickAt < RESUME_CLICK_COOLDOWN_MS) return;
    lastResumeClickAt = now;

    if (target && (typeof target === 'object' || typeof target === 'function')) {
      if (pendingResumeClicks.has(target)) return;
      const timer = window.setTimeout(() => {
        pendingResumeClicks.delete(target);
        clickPlayControl(target);
      }, 120);
      pendingResumeClicks.set(target, timer);
      return;
    }

    window.setTimeout(() => {
      clickPlayControl(target);
    }, 120);
  }

  function seekMedia(target, time) {
    if (!target || !Number.isFinite(time) || time < 0) return false;

    try {
      const currentTime = Number(target.currentTime);
      if (!Number.isFinite(currentTime) || Math.abs(currentTime - time) > UNPLAYED_SEEK_TOLERANCE_SECONDS) {
        target.currentTime = time;
      }
      return true;
    } catch {
      return false;
    }
  }

  function seekPlayer(player, time) {
    if (!player || !Number.isFinite(time) || time < 0) return false;

    try {
      if (typeof player.currentTime === 'function') {
        const currentTime = Number(player.currentTime());
        if (!Number.isFinite(currentTime) || Math.abs(currentTime - time) > UNPLAYED_SEEK_TOLERANCE_SECONDS) {
          player.currentTime(time);
        }
        return true;
      }

      const currentTime = Number(player.currentTime);
      if (!Number.isFinite(currentTime) || Math.abs(currentTime - time) > UNPLAYED_SEEK_TOLERANCE_SECONDS) {
        player.currentTime = time;
      }
      return true;
    } catch {
      return false;
    }
  }

  function resumeFromActivityReadStatus(status, videos, players) {
    if (!status || isActivityReadComplete(status)) return false;

    const seekTime = getFirstUnplayedTime(status);
    if (seekTime === null) return false;

    const videoTargets = videos && videos.length ? videos : getVideos();
    const playerTargets = players && players.length ? players : getPlayers();
    let resumed = false;

    videoTargets.forEach((video) => {
      if (seekMedia(video, seekTime)) {
        resumeByUserLikeClick(video);
        resumed = true;
      }
    });

    playerTargets.forEach((player) => {
      if (seekPlayer(player, seekTime)) {
        resumeByUserLikeClick(player);
        resumed = true;
      }
    });

    return resumed;
  }

  function checkActivityReadStatus(activityId, config) {
    if (!activityId) return Promise.resolve(false);

    const optionsConfig = Object.assign({
      force: false,
      allowNavigate: false,
      resumeOnIncomplete: true,
      videos: null,
      players: null
    }, config || {});

    return requestActivityReadStatus(activityId, optionsConfig.force).then((status) => {
      if (!status || activityId !== extractActivityIdFromUrl(window.location.href)) return false;

      if (isActivityReadComplete(status)) {
        if (optionsConfig.allowNavigate && options.autoNavigate) {
          startAutoNavigate(0);
        }
        return true;
      }

      clearAutoNavigate();
      if (optionsConfig.resumeOnIncomplete) {
        resumeFromActivityReadStatus(status, optionsConfig.videos, optionsConfig.players);
      }
      return false;
    });
  }

  function patchMediaPrototype(win) {
    try {
      const proto = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
      if (!proto || patchedMediaPrototypes.some((entry) => entry.proto === proto)) return;

      const descriptor = Object.getOwnPropertyDescriptor(proto, 'pause');
      const originalPause = proto.pause;
      if (typeof originalPause !== 'function') return;

      Object.defineProperty(proto, 'pause', {
        configurable: true,
        writable: true,
        value: function(...args) {
          if (shouldBlockPause(this)) {
            const result = originalPause.apply(this, args);
            resumeByUserLikeClick(this);
            return result;
          }

          return originalPause.apply(this, args);
        }
      });

      patchedMediaPrototypes.push({ proto, descriptor });
    } catch {}
  }

  function restoreMediaPrototypes() {
    while (patchedMediaPrototypes.length) {
      const { proto, descriptor } = patchedMediaPrototypes.pop();
      try {
        if (descriptor) {
          Object.defineProperty(proto, 'pause', descriptor);
        }
      } catch {}
    }
  }

  function patchVideo(video) {
    if (patchedVideos.has(video)) return;
    const descriptor = Object.getOwnPropertyDescriptor(video, 'pause');
    const originalPause = video.pause;
    patchedVideos.set(video, { descriptor, originalPause });
    try {
      Object.defineProperty(video, 'pause', {
        configurable: true,
        writable: true,
        value: function(...args) {
          if (shouldBlockPause(this)) {
            const result = originalPause.apply(this, args);
            resumeByUserLikeClick(this);
            return result;
          }

          return originalPause.apply(this, args);
        }
      });
    } catch {}
  }

  function restoreVideo(video) {
    if (!patchedVideos.has(video)) return;
    const { descriptor } = patchedVideos.get(video);
    try {
      if (descriptor) {
        Object.defineProperty(video, 'pause', descriptor);
      } else {
        delete video.pause;
      }
    } catch {}
    patchedVideos.delete(video);
  }

  function patchPlayer(player) {
    if (patchedPlayers.has(player) || typeof player.pause !== 'function') return;
    const originalPause = player.pause;
    patchedPlayers.set(player, originalPause);
    try {
      player.pause = function(...args) {
        if (!shouldBlockPlayerPause(this)) {
          return originalPause.apply(this, args);
        }

        const result = originalPause.apply(this, args);
        resumeByUserLikeClick(this);
        return result;
      };
    } catch {}
  }

  function restorePlayer(player) {
    if (!patchedPlayers.has(player)) return;
    try {
      player.pause = patchedPlayers.get(player);
    } catch {}
    patchedPlayers.delete(player);
  }

  function observeVideo(video) {
    if (observedVideos.has(video)) return;
    observedVideos.add(video);

    const maybeStartAutoNavigate = () => {
      if ((options.autoNavigate || options.antiPause) && isMediaEnded(video)) {
        checkActivityReadStatus(extractActivityIdFromUrl(window.location.href), {
          force: true,
          allowNavigate: options.autoNavigate,
          resumeOnIncomplete: true,
          videos: [video],
          players: []
        });
      }
    };

    video.addEventListener('ended', () => {
      if (options.autoNavigate || options.antiPause) {
        checkActivityReadStatus(extractActivityIdFromUrl(window.location.href), {
          force: true,
          allowNavigate: options.autoNavigate,
          resumeOnIncomplete: true,
          videos: [video],
          players: []
        });
      }
    }, true);
    video.addEventListener('timeupdate', maybeStartAutoNavigate, true);
    video.addEventListener('pause', () => {
      if (shouldBlockPause(video)) {
        resumeByUserLikeClick(video);
      }
    }, true);
  }

  function observePlayer(player) {
    if (observedPlayers.has(player) || typeof player.on !== 'function') return;
    observedPlayers.add(player);
    try {
      player.on('ended', () => {
        if (options.autoNavigate || options.antiPause) {
          checkActivityReadStatus(extractActivityIdFromUrl(window.location.href), {
            force: true,
            allowNavigate: options.autoNavigate,
            resumeOnIncomplete: true,
            videos: [],
            players: [player]
          });
        }
      });
      player.on('timeupdate', () => {
        if ((options.autoNavigate || options.antiPause) && isPlayerEnded(player)) {
          checkActivityReadStatus(extractActivityIdFromUrl(window.location.href), {
            force: true,
            allowNavigate: options.autoNavigate,
            resumeOnIncomplete: true,
            videos: [],
            players: [player]
          });
        }
      });
    } catch {}
  }

  function updateDebugAttributes(state) {
    try {
      const root = document.documentElement;
      if (!root) return;

      Object.entries(state).forEach(([key, value]) => {
        root.setAttribute(`data-tronclass-plus-plus-${key}`, String(value ?? ''));
      });
    } catch {}
  }

  function scanPlayersAndVideos() {
    if (!isActivityDomReady()) {
      updateDebugAttributes({
        ready: '0',
        videos: 0,
        players: 0,
        overlay: navigateOverlay ? '1' : '0'
      });
      updateScanTimer();
      return {
        videoCount: 0,
        playerCount: 0
      };
    }

    const docs = getAccessibleDocuments();
    const videos = getVideos();
    const players = getPlayers();
    const rawVideoCounts = getRawVideoCounts();
    const rawVideoCount = Math.max(rawVideoCounts.tag, rawVideoCounts.bodyTag, rawVideoCounts.query);
    const currentActivityKey = getAutoNavigateKey();
    const currentActivityId = extractActivityIdFromUrl(window.location.href);
    const currentActivityText = getCurrentRenderedActivityText();
    const isExplicitNonVideoText = isExplicitNonVideoActivityText(currentActivityText);

    if (activityKey !== currentActivityKey) {
      clearAutoNavigate();
      activityKey = currentActivityKey;
      activityFirstSeenAt = Date.now();
      activityHasSeenVideo = false;
      initialReadCheckedActivityId = null;
      cancelledAutoNavigateKey = null;
    }

    requestCurrentActivityInfo(currentActivityId);

    const currentActivityKind = getCurrentActivityKind();
    const currentActivityReadStatus = currentActivityId ? activityReadStatuses.get(currentActivityId) : null;
    updateDebugAttributes({
      ready: '1',
      activity: currentActivityId || '',
      kind: currentActivityKind,
      videos: videos.length,
      rawVideos: rawVideoCount,
      rawVideoTags: rawVideoCounts.tag,
      rawVideoBodyTags: rawVideoCounts.bodyTag,
      rawVideoQueries: rawVideoCounts.query,
      players: players.length,
      overlay: navigateOverlay ? '1' : '0',
      autoNavigate: options.autoNavigate ? '1' : '0',
      antiPause: options.antiPause ? '1' : '0',
      explicitNonVideo: isExplicitNonVideoText ? '1' : '0',
      readCompleteness: currentActivityReadStatus ? currentActivityReadStatus.completeness : ''
    });

    if (currentActivityKind === 'video' || videos.length > 0 || rawVideoCount > 0 || players.length > 0) {
      activityHasSeenVideo = true;
    }

    videos.forEach(observeVideo);
    players.forEach(observePlayer);

    if (
      currentActivityId &&
      (options.autoNavigate || options.antiPause) &&
      initialReadCheckedActivityId !== currentActivityId
    ) {
      initialReadCheckedActivityId = currentActivityId;
      checkActivityReadStatus(currentActivityId, {
        force: true,
        allowNavigate: options.autoNavigate,
        resumeOnIncomplete: true,
        videos,
        players
      });
    }

    if (options.antiPause) {
      docs.forEach((doc) => {
        if (doc.defaultView) patchMediaPrototype(doc.defaultView);
      });
      videos.forEach(patchVideo);
      videos.forEach((video) => {
        if (video.paused && !isMediaEnded(video)) resumeByUserLikeClick(video);
      });
      players.forEach(patchPlayer);
      players.forEach((player) => {
        if (isPlayerPaused(player) && !isPlayerEnded(player)) resumeByUserLikeClick(player);
      });
    } else {
      videos.forEach(restoreVideo);
      players.forEach(restorePlayer);
      restoreMediaPrototypes();
    }

    if (options.autoNavigate) {
      if (videos.some(isMediaEnded) || players.some(isPlayerEnded)) {
        checkActivityReadStatus(currentActivityId, {
          force: true,
          allowNavigate: true,
          resumeOnIncomplete: true,
          videos,
          players
        });
      } else if (videos.length || rawVideoCount || players.length) {
        cancelledAutoNavigateKey = null;
      } else if (
        currentActivityKind === 'nonVideo' &&
        !videos.length &&
        !players.length &&
        Date.now() - activityFirstSeenAt >= (
          isExplicitNonVideoText ? NON_VIDEO_SKIP_DELAY_MS : UNKNOWN_ACTIVITY_SKIP_DELAY_MS
        )
      ) {
        startAutoNavigate(0, {
          reason: 'nonVideo',
          message: '当前内容不是视频',
          action: '跳过'
        });
      } else if (
        currentActivityKind === 'unknown' &&
        !videos.length &&
        !players.length &&
        !activityHasSeenVideo &&
        Date.now() - activityFirstSeenAt >= UNKNOWN_ACTIVITY_SKIP_DELAY_MS
      ) {
        startAutoNavigate(0, {
          reason: 'nonVideo',
          message: '当前内容不是视频',
          action: '跳过'
        });
      }
    }

    updateScanTimer();
    return {
      videoCount: videos.length,
      playerCount: players.length
    };
  }

  function updateScanTimer() {
    const shouldScan = options.antiPause || options.autoNavigate;
    if (shouldScan && !scanTimer) {
      scanTimer = window.setInterval(scanPlayersAndVideos, 1500);
    } else if (!shouldScan && scanTimer) {
      window.clearInterval(scanTimer);
      scanTimer = null;
    }
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }

  function extractActivityIdFromUrl(rawUrl) {
    if (!rawUrl) return null;

    const value = String(rawUrl);
    const patterns = [
      /learning-activity(?:\/[^#?]*)?#\/(\d+)/i,
      /#\/(\d+)(?:[/?&]|$)/,
      /\/activities\/(\d+)(?:[/?#]|$)/i,
      /\/activity\/(\d+)(?:[/?#]|$)/i,
      /[?&]activity[_-]?id=(\d+)(?:&|$)/i
    ];

    for (const pattern of patterns) {
      const match = value.match(pattern);
      if (match) return match[1];
    }

    return null;
  }

  function isVideoActivity(activity) {
    if (!activity) return false;

    const type = String(activity.type || '').toLowerCase();
    return type === 'online_video';
  }

  function getCourseIdFromUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, window.location.href);
      const match = url.pathname.match(/\/course\/([^/]+)/i);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }

  function extractCourseActivityList(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.data)) return payload.data;
    if (payload.data && typeof payload.data === 'object' && Array.isArray(payload.data.activities)) {
      return payload.data.activities;
    }
    if (Array.isArray(payload.activities)) return payload.activities;
    return [];
  }

  function normalizeCourseActivityList(payload) {
    return extractCourseActivityList(payload)
      .map(normalizeActivity)
      .filter(isVideoActivity);
  }

  function logNextCourseActivity(courseId, activities) {
    const currentActivityId = extractActivityIdFromUrl(window.location.href);
    if (!courseId || !currentActivityId || !activities || !activities.length) return;

    const currentIndex = activities.findIndex((activity) => activity.id === currentActivityId);
    if (currentIndex < 0) return;

    const nextActivity = activities[currentIndex + 1];
    if (!nextActivity) return;

    try {
      console.log('[TronClass++] 下一个将跳转的activity:', nextActivity.title || nextActivity.id, nextActivity);
    } catch {}
  }

  function requestCourseActivities(courseId) {
    if (!courseId) return Promise.resolve([]);
    if (courseActivities.has(courseId)) return Promise.resolve(courseActivities.get(courseId));
    if (courseActivityRequests.has(courseId)) return courseActivityRequests.get(courseId);

    let url;
    try {
      url = new URL('/api/courses/' + courseId + '/activities?sub_course_id=0', window.location.origin).href;
    } catch {
      return Promise.resolve([]);
    }

    const request = window.fetch(url, {
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'X-Requested-With': 'XMLHttpRequest'
      }
    })
      .then((response) => (response && response.ok ? response.clone().json() : null))
      .then((payload) => {
        const activities = normalizeCourseActivityList(payload);
        courseActivities.set(courseId, activities);
        logNextCourseActivity(courseId, activities);
        return activities;
      })
      .catch(() => [])
      .finally(() => {
        courseActivityRequests.delete(courseId);
      });

    courseActivityRequests.set(courseId, request);
    return request;
  }

  function refreshCourseActivityContext() {
    const courseId = getCourseIdFromUrl(window.location.href);
    if (!courseId) return;

    const activities = courseActivities.get(courseId);
    if (activities) {
      logNextCourseActivity(courseId, activities);
      return;
    }

    requestCourseActivities(courseId);
  }

  function handleLocationChanged() {
    window.setTimeout(() => {
      if (lastHandledLocation === window.location.href) return;
      lastHandledLocation = window.location.href;
      refreshCourseActivityContext();
      scanPlayersAndVideos();
    }, 0);
  }

  function installLocationChangeWatcher() {
    if (window.__tronclassPlusPlusLocationWatcher) return;
    window.__tronclassPlusPlusLocationWatcher = true;

    try {
      const originalPushState = history.pushState;
      const originalReplaceState = history.replaceState;

      history.pushState = function(...args) {
        const result = originalPushState.apply(this, args);
        handleLocationChanged();
        return result;
      };

      history.replaceState = function(...args) {
        const result = originalReplaceState.apply(this, args);
        handleLocationChanged();
        return result;
      };
    } catch {}

    try { window.addEventListener('hashchange', handleLocationChanged); } catch {}
    try { window.addEventListener('popstate', handleLocationChanged); } catch {}
  }

  function isSafeActivityTarget(rawUrl, activityId) {
    if (!rawUrl || !activityId) return false;

    try {
      const url = new URL(rawUrl, window.location.href);
      if (url.origin !== window.location.origin) return false;
      if (/\/api\//i.test(url.pathname)) return false;

      const targetActivityId = extractActivityIdFromUrl(url.href);
      if (targetActivityId !== activityId) return false;

      const currentCourseId = getCourseIdFromUrl(window.location.href);
      const targetCourseId = getCourseIdFromUrl(url.href);
      if (currentCourseId && targetCourseId && currentCourseId !== targetCourseId) return false;

      return true;
    } catch {
      return false;
    }
  }

  function getNavigationDebugState() {
    const currentActivityId = extractActivityIdFromUrl(window.location.href);
    const courseId = getCourseIdFromUrl(window.location.href);
    const activities = (courseActivities.get(courseId) || []).map((activity, index) => ({
      index,
      id: activity.id,
      type: activity.type,
      title: activity.title,
      url: activity.url
    }));
    const currentIndex = activities.findIndex((activity) => activity.id === currentActivityId);
    const nextActivity = currentIndex >= 0
      ? activities[currentIndex + 1]
      : null;

    return {
      href: window.location.href,
      courseId,
      currentActivityId,
      currentIndex,
      nextActivity: nextActivity || null,
      activityCount: activities.length,
      activities
    };
  }

  function buildActivityUrl(activityId, href) {
    if (href && isSafeActivityTarget(href, activityId)) return href;

    const current = window.location.href;
    if (/#\/\d+/.test(current)) {
      return current.replace(/#\/\d+/, `#/${activityId}`);
    }

    if (/\/activities\/\d+/.test(current)) {
      return current.replace(/\/activities\/\d+/, `/activities/${activityId}`);
    }

    if (/\/activity\/\d+/.test(current)) {
      return current.replace(/\/activity\/\d+/, `/activity/${activityId}`);
    }

    const url = new URL(current);
    url.hash = `/${activityId}`;
    return url.href;
  }

  function navigateToActivity(activityId, href) {
    const nextUrl = buildActivityUrl(activityId, href);
    if (!nextUrl || nextUrl === window.location.href) return false;
    if (!isSafeActivityTarget(nextUrl, activityId)) return false;

    window.location.assign(nextUrl);
    return true;
  }

  function clickElement(el) {
    try {
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center' });
      }
    } catch {}

    try {
      const win = el.ownerDocument.defaultView || window;
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      const x = rect ? rect.left + rect.width / 2 : 0;
      const y = rect ? rect.top + rect.height / 2 : 0;
      const pointerOptions = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: win,
        clientX: x,
        clientY: y
      };

      if (typeof win.PointerEvent === 'function') {
        el.dispatchEvent(new win.PointerEvent('pointerdown', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, pointerOptions)));
      }
      el.dispatchEvent(new win.MouseEvent('mousedown', pointerOptions));
      if (typeof win.PointerEvent === 'function') {
        el.dispatchEvent(new win.PointerEvent('pointerup', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, pointerOptions)));
      }
      el.dispatchEvent(new win.MouseEvent('mouseup', pointerOptions));
      el.dispatchEvent(new win.MouseEvent('click', pointerOptions));
      return true;
    } catch {}

    try {
      el.click();
      return true;
    } catch {
      return false;
    }
  }

  function navigateToNextActivityFromList() {
    const courseId = getCourseIdFromUrl(window.location.href);
    const currentActivityId = extractActivityIdFromUrl(window.location.href);
    if (!courseId || !currentActivityId) return Promise.resolve(false);

    return requestCourseActivities(courseId).then((activities) => {
      const currentIndex = activities.findIndex((activity) => activity.id === currentActivityId);
      if (currentIndex < 0) return false;

      const nextActivity = activities[currentIndex + 1];
      if (!nextActivity) return false;

      return navigateToActivity(nextActivity.id, nextActivity.url);
    });
  }

  function clearAutoNavigate() {
    if (navigateDelayTimer) {
      window.clearTimeout(navigateDelayTimer);
      navigateDelayTimer = null;
    }
    if (navigateTimer) {
      window.clearInterval(navigateTimer);
      navigateTimer = null;
    }
    if (navigateOverlay) {
      navigateOverlay.remove();
      navigateOverlay = null;
    }
  }

  function cancelAutoNavigate() {
    cancelledAutoNavigateKey = getAutoNavigateKey();
    clearAutoNavigate();
  }

  function getAutoNavigateMessage(config, remaining) {
    if (config && config.reason === 'nonVideo') {
      return `${config.message || '当前内容不是视频'}，${remaining} 秒后${config.action || '跳过'}`;
    }

    return `当前播放已完成，${remaining} 秒后跳转`;
  }

  function startAutoNavigate(delaySeconds, config) {
    if (navigateOverlay || navigateDelayTimer) return;
    if (cancelledAutoNavigateKey === getAutoNavigateKey()) return;
    if (!isActivityDomReady()) return;

    navigateDelayTimer = window.setTimeout(() => {
      navigateDelayTimer = null;
      if (!options.autoNavigate || navigateOverlay) return;
      if (cancelledAutoNavigateKey === getAutoNavigateKey()) return;
      if (!isActivityDomReady()) return;

      let remaining = AUTO_NAVIGATE_COUNTDOWN_SECONDS;
      const overlay = document.createElement('div');
      overlay.className = 'tronclass-plus-plus-auto-navigate-overlay';
      overlay.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:2147483646',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'flex-direction:column',
        'gap:18px',
        'background:rgba(0,0,0,0.55)',
        'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Arial,sans-serif',
        'color:#fff'
      ].join(';');

      const text = document.createElement('div');
      text.style.cssText = 'font-size:20px;font-weight:600;text-align:center;';
      text.textContent = getAutoNavigateMessage(config, remaining);

      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = '取消';
      cancel.style.cssText = [
        'border:0',
        'border-radius:6px',
        'background:#e64553',
        'color:#fff',
        'padding:8px 24px',
        'font-size:14px',
        'font-weight:600',
        'cursor:pointer'
      ].join(';');
      cancel.addEventListener('click', cancelAutoNavigate);

      overlay.append(text, cancel);
      document.body.appendChild(overlay);
      navigateOverlay = overlay;

      navigateTimer = window.setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          clearAutoNavigate();
          navigateToNextActivityFromList()
            .then((navigated) => {
              if (!navigated) {
                cancelledAutoNavigateKey = getAutoNavigateKey();
              }
            })
            .catch(() => {
              cancelledAutoNavigateKey = getAutoNavigateKey();
            });
          return;
        }
        text.textContent = getAutoNavigateMessage(config, remaining);
      }, 1000);
    }, Math.max(0, delaySeconds || 0) * 1000);
  }

  function getState() {
    const scan = scanPlayersAndVideos();
    return {
      antiPause: !!options.antiPause,
      autoNavigate: !!options.autoNavigate,
      hasVideo: scan.videoCount > 0 || scan.playerCount > 0,
      videoCount: scan.videoCount,
      playerCount: scan.playerCount
    };
  }

  function setOption(name, value) {
    if (name === 'antiPause') {
      options.antiPause = !!value;
    } else if (name === 'autoNavigate') {
      options.autoNavigate = !!value;
      if (!options.autoNavigate) {
        clearAutoNavigate();
      }
    }
    saveOptions();
    return getState();
  }

  function installActivityNetworkCapture() {
    try {
      if (!window.__tronclassPlusPlusActivityNetworkCapture && typeof window.fetch === 'function') {
        const originalFetch = window.fetch;
        window.fetch = function(...args) {
          const result = originalFetch.apply(this, args);
          try {
            result.then((response) => {
              const url = response && response.url ? response.url : getRequestUrl(args[0]);
              if (!/course|activ|module|syllabus|score/i.test(url || '')) return;
              response.clone().json()
                .then(captureActivityPayload)
                .catch(() => {});
            }).catch(() => {});
          } catch {}
          return result;
        };
        window.__tronclassPlusPlusActivityNetworkCapture = true;
      }
    } catch {}

    try {
      if (!window.__tronclassPlusPlusActivityXhrCapture && window.XMLHttpRequest) {
        const originalOpen = XMLHttpRequest.prototype.open;
        const originalSend = XMLHttpRequest.prototype.send;

        XMLHttpRequest.prototype.open = function(method, url, ...rest) {
          this.__tronclassPlusPlusUrl = url;
          return originalOpen.apply(this, [method, url, ...rest]);
        };

        XMLHttpRequest.prototype.send = function(...args) {
          try {
            this.addEventListener('load', () => {
              const url = this.responseURL || this.__tronclassPlusPlusUrl || '';
              if (!/course|activ|module|syllabus|score/i.test(url)) return;
              const contentType = this.getResponseHeader && this.getResponseHeader('content-type');
              if (contentType && !/json/i.test(contentType)) return;
              const responseText = this.responseText;
              if (!responseText || !String(responseText).trim()) return;
              try { captureActivityPayload(JSON.parse(responseText)); } catch {}
            }, { once: true });
          } catch {}
          return originalSend.apply(this, args);
        };

        window.__tronclassPlusPlusActivityXhrCapture = true;
      }
    } catch {}

    harvestKnownGlobals();
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const message = event.data;
    if (!message || message.source !== SOURCE_IN || !message.id) return;

    try {
      let state;
      if (message.action === 'GET_VIDEO_STATE') {
        state = getState();
      } else if (message.action === 'SET_VIDEO_OPTION') {
        state = setOption(message.payload && message.payload.option, message.payload && message.payload.enabled);
      } else {
        throw new Error('Unknown action');
      }

      window.postMessage({
        source: SOURCE_OUT,
        id: message.id,
        ok: true,
        state
      }, '*');
    } catch (error) {
      window.postMessage({
        source: SOURCE_OUT,
        id: message.id,
        ok: false,
        error: error.message
      }, '*');
    }
  });

  window.__tronclassPlusPlusVideoDebug = {
    getNavigationState: getNavigationDebugState,
    navigateToNextActivity: navigateToNextActivityFromList,
    scan: getState
  };

  try {
    document.addEventListener('click', onUserActivate, true);
    document.addEventListener('keydown', onUserActivate, true);
    window.addEventListener('unhandledrejection', (event) => {
      if (isAutoplayBlockedError(event.reason)) {
        showUserActivationTip();
        if (typeof event.preventDefault === 'function') event.preventDefault();
      }
    });
  } catch {}

  installLocationChangeWatcher();
  installActivityNetworkCapture();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      refreshCourseActivityContext();
      scanPlayersAndVideos();
    }, { once: true });
  } else {
    refreshCourseActivityContext();
    scanPlayersAndVideos();
  }
})();
