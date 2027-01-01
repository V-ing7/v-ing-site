/* ================================================================
   微影 V-ing · Interactive System
   ================================================================ */
(function(){
  'use strict';

  /* ================================================================
     GitHub Data Sync — v3.0 (Deep Stability Optimization)
     - Multi-source loading with priority, validation, and graceful fallback
     - Save queue with merge-on-conflict, exponential backoff, timeout guard
     - Adaptive auto-refresh with exponential backoff on failures
     - Online/offline detection with automatic reconnection
     ================================================================== */
  var GH_REPO = 'V-ing7/v-ing-site';
  var GH_FILE = 'data.json';
  var GH_BRANCH = 'main';
  var GH_RAW = 'https://raw.githubusercontent.com/' + GH_REPO + '/' + GH_BRANCH + '/' + GH_FILE;
  var WORKER_API = (function(){
    // 智能判断：在 Cloudflare Pages 上用同源，其他域名（如 GitHub Pages）跨域调用
    var host = window.location.hostname;
    if (host === 'v-ing-site.pages.dev' || host === 'localhost' || host === '127.0.0.1' || /(^|\.)workers\.dev$/.test(host)) {
      return ''; // 同源（含 Cloudflare 预览环境）
    }
    return 'https://v-ing-site.pages.dev'; // 跨域到 Cloudflare Pages
  })();

  /* ---- Sync State ---- */
  var ghDataSHA = null;           // Current file SHA for GitHub API
  var ghSyncStatus = 'loading';   // loading | success | error | offline | saving | saved
  var ghLastLoadTime = 0;         // Timestamp of last load attempt
  var ghLastSuccessfulLoad = 0;   // Timestamp of last successful load
  var ghLastSaveTime = 0;         // Timestamp of last save start
  var ghLastSuccessfulSave = 0;   // Timestamp of last successful save
  var ghLastAppliedDataTime = ''; // lastUpdated of last applied data (prevents stale overwrites)

  /* ---- Save Queue State ---- */
  var _saveQueue = [];            // Pending save data snapshots
  var _saveInProgress = false;    // Active save flag
  var _saveRetryCount = 0;        // Current retry attempt
  var _saveMaxRetries = 4;        // Max retries per save
  var _saveDebounceTimer = null;  // Debounce timer
  var _saveStuckGuard = null;     // Watchdog timer for stuck saves
  var _saveStuckTimeout = 15000;  // 15s stuck guard

  /* ---- Auto-refresh State ---- */
  var _refreshTimer = null;
  var _refreshBaseInterval = 30000;  // 30s base interval
  var _refreshCurrentInterval = 30000;
  var _refreshConsecutiveFailures = 0;
  var _refreshMaxBackoff = 120000;   // Max 2 min backoff
  var _refreshIsBackground = false;  // Whether current load is background refresh

  /* ---- Offline Detection ---- */
  var _isOnline = ('onLine' in navigator) ? navigator.onLine : true;
  var _onlineHandlerBound = false;

  /* ================================================================
     Utility Functions
     ================================================================ */
  function _nowISO(){ return new Date().toISOString(); }

  // Shared HTML-escape helper (hoisted). Used by all renderers that build
  // HTML strings via innerHTML to prevent stored XSS. Added v6.0 fix —
  // previously escapeHtml only existed in nested/second-IIFE scopes, so
  // callers in this (first) IIFE hit "escapeHtml is not defined" and the
  // whole data-render chain aborted (sync badge stuck on 同步中...).
  function escapeHtml(str){
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function _log(msg, level){
    var prefix = '[V-ing Sync]';
    if(level === 'warn'){ console.warn(prefix, msg); }
    else if(level === 'error'){ console.error(prefix, msg); }
    else{ console.log(prefix, msg); }
  }

  // UTF-8 safe base64 decode
  function b64Decode(str){
    var binary = atob(str.replace(/\n/g, ''));
    var bytes = new Uint8Array(binary.length);
    for(var i=0; i<binary.length; i++){ bytes[i] = binary.charCodeAt(i); }
    return new TextDecoder('utf-8').decode(bytes);
  }

  // UTF-8 safe base64 encode
  function b64Encode(str){
    var bytes = new TextEncoder().encode(str);
    var binary = '';
    for(var i=0; i<bytes.length; i++){ binary += String.fromCharCode(bytes[i]); }
    return btoa(binary);
  }

  // Fetch with timeout and AbortController support
  function fetchWithTimeout(url, options, timeoutMs){
    var controller = new AbortController();
    var timeoutId = setTimeout(function(){ controller.abort(); }, timeoutMs);
    var opts = options || {};
    opts.signal = controller.signal;
    return fetch(url, opts).then(function(res){
      clearTimeout(timeoutId);
      return res;
    }).catch(function(err){
      clearTimeout(timeoutId);
      if(err.name === 'AbortError'){
        throw new Error('timeout ' + timeoutMs + 'ms');
      }
      throw err;
    });
  }

  // Validate that data has expected structure
  function _isValidData(data){
    if(!data || typeof data !== 'object') return false;
    if(!data.streamers || typeof data.streamers !== 'object') return false;
    // lastUpdated can be missing on very old versions, but should be string if present
    if(data.lastUpdated !== undefined && typeof data.lastUpdated !== 'string') return false;
    return true;
  }

  /* ================================================================
     Sync Status UI
     ================================================================ */
  function setSyncStatus(status, msg){
    ghSyncStatus = status;
    // __ghSyncStatus is exposed via Object.defineProperty getter (line ~3386)
    var el = document.getElementById('syncStatusBadge');
    if(!el) return;
    var labels = {
      loading:   { text: '同步中...', cls: 'sync-loading' },
      success:   { text: '已同步',   cls: 'sync-success' },
      error:     { text: '同步失败', cls: 'sync-error' },
      offline:   { text: '离线模式', cls: 'sync-offline' },
      saving:    { text: '保存中...', cls: 'sync-loading' },
      saved:     { text: '已保存',   cls: 'sync-success' },
      syncing:   { text: '同步中...', cls: 'sync-loading' },
      pending:   { text: '有更新',   cls: 'sync-pending' }
    };
    var info = labels[status] || labels.loading;
    el.textContent = msg || info.text;
    el.className = 'sync-badge ' + info.cls;
    // Add title with last sync time for more context
    if(ghLastSuccessfulLoad){
      var d = new Date(ghLastSuccessfulLoad);
      var timeStr = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      el.title = '最后同步: ' + timeStr;
    }
  }

  /* ================================================================
     Cloudflare Deploy Trigger (non-blocking, best-effort)
     ================================================================ */
  function triggerCloudflareDeploy(){
    fetchWithTimeout(WORKER_API + '/api/v-ing-deploy', {
      method: 'POST',
      headers: { 'X-Password': _getWsPassword() }
    }, 4000)
      .then(function(r){ return r.json(); })
      .then(function(d){
        if(d.ok){ _log('Cloudflare deployment retried'); }
        else{ _log('CF retry: ' + (d.error || 'unknown'), 'warn'); }
      })
      .catch(function(err){ _log('CF deploy best-effort failed: ' + err.message, 'warn'); });
  }

  /* ================================================================
       Data Loading — D1 API single source
       - Reads directly from Cloudflare D1 database via Pages Functions
       - Timestamp-based freshness check
       - Edit-mode aware: notify of new data without overwriting edits
       ================================================================ */
  var _loadState = null;        // Current foreground load state
  var _bgLoadState = null;      // Current background load state
  var _hasNewDataPending = false; // New data available while in edit mode

  function ghLoad(options){
    var opts = options || {};
    var isBackground = opts.background || false;
    var force = opts.force || false;

    // Smart state management:
    // - Foreground load takes precedence (upgrades background to foreground)
    // - Background load reuses existing foreground or background load
    if(isBackground){
      if(_loadState && _loadState.pending){
        _log('Background refresh: foreground load in progress, reusing', 'debug');
        return _loadState.promise;
      }
      if(_bgLoadState && _bgLoadState.pending){
        _log('Background refresh already in progress, reusing', 'debug');
        return _bgLoadState.promise;
      }
    } else {
      // Foreground load: if background is running, upgrade it
      if(_bgLoadState && _bgLoadState.pending){
        _log('Foreground load: upgrading background refresh');
        setSyncStatus('loading');
        // We can't really "upgrade" the promise, but we can show loading
        // and return the same promise (it will still resolve correctly)
        return _bgLoadState.promise.then(function(data){
          setSyncStatus('success');
          return data;
        }).catch(function(err){
          setSyncStatus('error');
          throw err;
        });
      }
      if(_loadState && _loadState.pending){
        _log('Foreground load already in progress, reusing');
        return _loadState.promise;
      }
      setSyncStatus('loading');
    }

    ghLastLoadTime = Date.now();
    _hasNewDataPending = false;

    var cacheBust = Date.now();
    var bestData = null;
    var bestTime = null;
    var bestSource = null;
    var bestSHA = null;
    var sourcesCompleted = 0;
    var totalSources = 1;
    var resolvedFirst = false;
    var firstResolveData = null;
    var baselineTime = ghLastAppliedDataTime || '';

    // Single source: D1 API (same-origin Pages Functions)
    var sources = [
      {
        name: 'D1 API',
        priority: 0,
        timeout: 6000,
        fetch: function(){
          return fetchWithTimeout(WORKER_API + '/api/v-ing-data?t=' + cacheBust, {}, 6000).then(function(res){
            if(!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          }).then(function(json){
            return { data: json.data, fromAPI: true };
          });
        }
      }
    ];

    function considerResult(sourceName, result, sourceIdx){
      sourcesCompleted++;
      if(!result || !_isValidData(result.data)){
        _log(sourceName + ': invalid or empty data, skipped', 'warn');
        return;
      }
      var dataTime = result.data.lastUpdated || '';

      // FRESHNESS CHECK v2: compare against global baseline, not local bestData
      // This prevents re-applying identical data on every refresh cycle
      var isStale = baselineTime && dataTime && dataTime <= baselineTime;
      if(isStale){
        _log(sourceName + ': same or older data (ts: ' + dataTime + '), skipped', 'debug');
        // Data is valid but not newer — still resolve the promise as "up to date"
        if(!resolvedFirst){
          resolvedFirst = true;
          firstResolveData = result.data;
          if(!bestData){
            bestData = result.data;
            bestTime = dataTime;
            bestSource = sourceName;
          }
          ghLastSuccessfulLoad = Date.now();
          _refreshConsecutiveFailures = 0;
          _refreshCurrentInterval = _refreshBaseInterval;
          if(!isBackground){
            setSyncStatus('success');
          }
        }
        return;
      }

      var isNewer = !bestData || (dataTime && dataTime > bestTime);

      if(isNewer){
        bestData = result.data;
        bestTime = dataTime;
        bestSource = sourceName;
        if(result.fromAPI && result.sha){
          bestSHA = result.sha;
        }

        // Only apply to UI if data is actually newer than what we have
        var isActuallyNew = !baselineTime || (dataTime && dataTime > baselineTime);

        if(isActuallyNew){
          ghLastAppliedDataTime = dataTime;
          if(result.fromAPI && result.sha){
            ghDataSHA = result.sha;
          }

          // Edit-mode awareness: if in edit mode, don't overwrite, just notify
          var inEditMode = editModeActive || subpageEditMode;
          if(isBackground && inEditMode){
            _hasNewDataPending = true;
            _log('↻ New data from ' + sourceName + ' available (edit mode - pending)');
            setSyncStatus('pending');
          } else {
            _log('✓ ' + sourceName + (dataTime ? ' (ts: ' + dataTime + ')' : ''));
            applyRemoteData(result.data);
          }
        } else {
          _log(sourceName + ': same timestamp as current, no update needed', 'debug');
        }

        if(!resolvedFirst){
          resolvedFirst = true;
          firstResolveData = result.data;
          if(!isBackground){
            setSyncStatus('success');
          }
          ghLastSuccessfulLoad = Date.now();
          _refreshConsecutiveFailures = 0;
          _refreshCurrentInterval = _refreshBaseInterval;
        } else if(isActuallyNew && !(_hasNewDataPending && (editModeActive || subpageEditMode))){
          _log('↻ Newer data from ' + sourceName + ', UI updated');
        }
      }
    }

    // Launch single source
    sources[0].fetch().then(function(result){
      considerResult(sources[0].name, result, 0);
    }).catch(function(err){
      sourcesCompleted++;
      _log(sources[0].name + ' failed: ' + err.message, 'warn');
    });

    var promise = new Promise(function(resolve, reject){
      // Fast resolve: as soon as we have valid data
      var fastTimer = setInterval(function(){
        if(resolvedFirst && firstResolveData){
          clearInterval(fastTimer);
          clearTimeout(failTimer);
          resolve(firstResolveData);
        }
      }, 50);

      // Fail-safe timeout: if no data after 7s, fail or use whatever we have
      var failTimer = setTimeout(function(){
        clearInterval(fastTimer);
        if(bestData){
          _log('Partial success: ' + sourcesCompleted + '/' + totalSources + ' sources responded');
          resolve(bestData);
        } else {
          _log('All ' + totalSources + ' sources failed', 'error');
          if(!isBackground){
            if(!_isOnline){
              setSyncStatus('offline');
            } else {
              setSyncStatus('error');
            }
          }
          reject(new Error('All sources failed'));
        }
      }, 7000);
    });

    // Track state separately for foreground vs background
    if(isBackground){
      _bgLoadState = { pending: true, promise: promise };
      promise.finally(function(){
        _bgLoadState = null;
      });
    } else {
      _loadState = { pending: true, promise: promise };
      promise.finally(function(){
        _loadState = null;
      });
    }

    return promise;
  }

  /* ================================================================
     Apply Remote Data to UI
     v4.0 Smart Update: only re-render changed sections
     ================================================================ */
  var _lastAppliedSignatures = {}; // Track data signatures for change detection

  function _getDataSignature(data){
    // Fast signature for change detection (not cryptographic, just for comparison)
    try{
      return JSON.stringify(data);
    }catch(e){
      return String(Math.random());
    }
  }

  function _hasChanged(key, data){
    var sig = _getDataSignature(data);
    var changed = _lastAppliedSignatures[key] !== sig;
    if(changed){
      _lastAppliedSignatures[key] = sig;
    }
    return changed;
  }

  function applyRemoteData(data){
    window.__vingData = data;

    // Theme
    if(data.theme && _hasChanged('theme', data.theme)){
      html.setAttribute('data-theme', data.theme);
      localStorage.setItem('v-ing-theme', data.theme);
    }

    // Language
    if(data.lang && data.lang !== lang){
      lang = data.lang;
      localStorage.setItem('v-ing-lang', lang);
      applyLang();
    }

    // Streamers / 日报月份（每个月份独立存储在 reportHistory[YYYY-MM]）
    if(unifiedPanel){
      var _repMigrated = false;
      try{ _repMigrated = reportEnsureModel(); }catch(e){ console.error('[V-ing] report model error:', e); }
      try{ reportRenderSelectedMonth(); }catch(e){ console.error('[V-ing] report render error:', e); }
      if(_repMigrated && typeof ghSave === 'function'){ try{ ghSave(window.__vingData); }catch(e){} }
    } else if(data.streamers){
      streamerData = data.streamers;
    }

    // Operation log
    if(data.operationLog && _hasChanged('operationLog', data.operationLog)){
      renderConsolePanel(data);
    }

    // Kanban tasks - only re-render if changed
    if(data.kanbanTasks && window.__renderKanbanFromData){
      if(_hasChanged('kanbanTasks', data.kanbanTasks)){
        window.__renderKanbanFromData(data.kanbanTasks);
      }
    }

    // Storyboard projects - only re-render if changed
    if(data.storyboardProjects && Array.isArray(data.storyboardProjects) && window.__renderStoryboard){
      if(_hasChanged('storyboardProjects', data.storyboardProjects)){
        window.__renderStoryboard(data.storyboardProjects);
      }
    } else if(data.storyboard && window.__renderStoryboard){
      if(_hasChanged('storyboard', data.storyboard)){
        window.__renderStoryboard(data.storyboard);
      }
    }

    // 影视创作心智图（实时同步）
    if(window.__renderMindmap){
      if(data.mindmap){
        if(_hasChanged('mindmap', data.mindmap)){
          window.__renderMindmap(data.mindmap);
        }
      } else {
        window.__renderMindmap(null);
      }
    }

    // 零小跑智能体
    if(data.lingxiaopaoAgent){
      if(_hasChanged('lingxiaopaoAgent', data.lingxiaopaoAgent)){
        renderLingxiaopao(data.lingxiaopaoAgent);
      }
    } else {
      // No agent data yet — initialize with default and save
      var defaultAgent = getLingxiaopaoDefault();
      renderLingxiaopao(defaultAgent);
    }

    // Vmi 智能体
    if(data.vmiAgent){
      if(_hasChanged('vmiAgent', data.vmiAgent)){
        renderVmi(data.vmiAgent);
      }
    } else {
      var defaultVmi = getVmiDefault();
      renderVmi(defaultVmi);
    }

    // Cgi 智能体（CG 素材库）
    if(data.cgAgent){
      if(_hasChanged('cgAgent', data.cgAgent)){
        renderCgAgent(data.cgAgent);
      }
    } else {
      var defaultCg = getCgDefault();
      renderCgAgent(defaultCg);
    }
  }

  /* ================================================================
     Save System — Queue-based with merge-on-conflict + backoff
     ================================================================ */

  // Password prompt modal — shown when save needs a password
  function _promptForPassword(){
    return new Promise(function(resolve, reject){
      var existing = document.getElementById('pwdPromptOverlay');
      if(existing) existing.remove();

      var overlay = document.createElement('div');
      overlay.id = 'pwdPromptOverlay';
      var isLight = html.getAttribute('data-theme') === 'light';
      var bg = isLight ? '#ffffff' : '#1c1c1e';
      var fg = isLight ? '#1c1c1e' : '#ffffff';
      var sub = isLight ? '#8e8e93' : '#8e8e93';
      var border = isLight ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.1)';
      var inputBg = isLight ? 'rgba(0,0,0,0.04)' : 'rgba(255,255,255,0.06)';

      overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:99999;display:flex;align-items:center;justify-content:center;opacity:0;transition:opacity .2s ease;';
      overlay.innerHTML =
        '<div id="pwdPromptCard" style="background:' + bg + ';border-radius:16px;padding:28px 24px;max-width:340px;width:90%;box-shadow:0 12px 40px rgba(0,0,0,0.3);transform:scale(0.9);transition:transform .2s ease;">' +
          '<h3 style="margin:0 0 6px;color:' + fg + ';font-size:1.15rem;font-weight:700;">' + (lang==='zh'?'需要密码':'Password Required') + '</h3>' +
          '<p style="margin:0 0 18px;color:' + sub + ';font-size:0.85rem;">' + (lang==='zh'?'保存数据需要工作台密码<br>提示：个人英文名':'Enter workspace password to save<br>Hint: personal English name') + '</p>' +
          '<input type="text" id="pwdPromptInput" placeholder="' + (lang==='zh'?'输入密码':'Enter password') + '" style="width:100%;box-sizing:border-box;padding:12px 14px;border-radius:10px;border:1px solid ' + border + ';background:' + inputBg + ';color:' + fg + ';font-size:1rem;margin-bottom:14px;outline:none;" />' +
          '<div style="display:flex;gap:10px;">' +
            '<button id="pwdPromptCancel" style="flex:1;padding:11px;border-radius:10px;border:none;background:' + inputBg + ';color:' + fg + ';cursor:pointer;font-size:0.9rem;">' + (lang==='zh'?'取消':'Cancel') + '</button>' +
            '<button id="pwdPromptOK" style="flex:1;padding:11px;border-radius:10px;border:none;background:#ffdcb4;color:#1c1c1e;cursor:pointer;font-size:0.9rem;font-weight:600;">' + (lang==='zh'?'确认':'OK') + '</button>' +
          '</div>' +
          '<p id="pwdPromptError" style="margin:10px 0 0;color:#ff453a;font-size:0.8rem;display:none;">' + (lang==='zh'?'密码错误，请重试':'Wrong password, try again') + '</p>' +
        '</div>';

      document.body.appendChild(overlay);
      requestAnimationFrame(function(){
        overlay.style.opacity = '1';
        var card = document.getElementById('pwdPromptCard');
        if(card) card.style.transform = 'scale(1)';
      });

      var input = document.getElementById('pwdPromptInput');
      var error = document.getElementById('pwdPromptError');
      var card = document.getElementById('pwdPromptCard');

      setTimeout(function(){ if(input) input.focus(); }, 200);

      function cleanup(){
        overlay.style.opacity = '0';
        if(card) card.style.transform = 'scale(0.9)';
        setTimeout(function(){ overlay.remove(); }, 200);
      }

      function submit(){
        // SECURITY FIX v6.0: no client-side password check.
        // Just collect whatever user types; server validates on PUT.
        var pwd = input.value.trim();
        if(!pwd){
          error.style.display = 'block';
          input.focus();
          return;
        }
        sessionStorage.setItem(WS_PWD_KEY, pwd);
        sessionStorage.setItem(WS_LOCK_KEY, '1');
        cleanup();
        resolve(pwd);
      }

      function cancel(){
        cleanup();
        reject(new Error('Password input cancelled'));
      }

      document.getElementById('pwdPromptOK').addEventListener('click', submit);
      document.getElementById('pwdPromptCancel').addEventListener('click', cancel);
      input.addEventListener('keydown', function(e){
        if(e.key === 'Enter'){ e.preventDefault(); submit(); }
        if(e.key === 'Escape'){ e.preventDefault(); cancel(); }
      });
    });
  }

  // Public: queue a save with debounce
  function ghSave(data){
    // Update local timestamp immediately to prevent auto-refresh overwrite
    data.lastUpdated = _nowISO();
    ghLastSaveTime = Date.now();
    _postSaveVerifyCount = 0; // Reset post-save verification counter

    // Add to queue (merge with existing pending saves)
    _saveQueue.push({
      data: JSON.parse(JSON.stringify(data)), // deep copy snapshot
      timestamp: Date.now()
    });

    // Clear existing debounce timer
    if(_saveDebounceTimer){
      clearTimeout(_saveDebounceTimer);
    }

    // Debounce: 200ms — below human perception threshold, avoids API spam
    _saveDebounceTimer = setTimeout(function(){
      _processSaveQueue();
    }, 200);
  }

  // Process the save queue: merge all pending saves into one, then execute
  function _processSaveQueue(){
    if(_saveQueue.length === 0) return;
    if(_saveInProgress) return; // Will be picked up when current save finishes

    // Merge: use the latest pending save's data (since it's most recent)
    var latest = _saveQueue[_saveQueue.length - 1];
    _saveQueue = []; // Clear queue
    _saveRetryCount = 0;

    _executeSave(latest.data);
  }

  // Top-level keys that should never be missing from a save payload.
  // If any of these are absent, the in-memory __vingData is stale/broken
  // and we must pull the full current state from D1 before writing.
  var _REQUIRED_TOP_KEYS = ['streamers', 'operationLog', 'reportHistory', 'kanbanTasks'];

  // Pull any missing top-level keys from D1 right before PUT.
  // Prevents the "partial object overwrite" scenario that once wiped
  // streamers/operationLog entirely when only vmiAgent was in memory.
  function _patchFromD1IfNeeded(data){
    var missing = _REQUIRED_TOP_KEYS.filter(function(k){
      return !(k in data) || data[k] == null;
    });
    if(missing.length === 0) return Promise.resolve(data);

    _log('Save payload missing keys [' + missing.join(',') + '] — patching from D1', 'warn');
    return fetchWithTimeout(WORKER_API + '/api/v-ing-data?p=' + Date.now(), {}, 5000)
      .then(function(res){ return res.ok ? res.json() : null; })
      .then(function(json){
        if(json && json.data){
          missing.forEach(function(k){
            if(k in json.data){
              data[k] = json.data[k];
            }
          });
          // Also copy any other top-level key we don't have
          Object.keys(json.data).forEach(function(k){
            if(!(k in data)) data[k] = json.data[k];
          });
          _log('✓ Patched missing keys from D1');
        } else {
          _log('D1 patch fetch failed, saving with current data anyway', 'warn');
        }
        return data;
      })
      .catch(function(){ return data; });
  }

  // Execute a single save with retry logic
  function _executeSave(data){
    // Check if password is available before attempting save
    if(!_getWsPassword()){
      _log('No password set, prompting for password before save');
      _promptForPassword().then(function(){
        _executeSave(data);
      }).catch(function(){
        _log('Password input cancelled, save aborted', 'warn');
        setSyncStatus('error');
      });
      return;
    }

    // === Front-end merge protection ===
    // Patch any missing top-level keys from D1 before writing.
    _patchFromD1IfNeeded(data).then(function(safeData){
      // Keep the caller's reference (window.__vingData) in sync with the
      // patched version so subsequent saves don't repeat the patch.
      if(window.__vingData === data){
        window.__vingData = safeData;
      }
      _reallyExecuteSave(safeData);
    });
  }

  function _reallyExecuteSave(data){
    _saveInProgress = true;
    setSyncStatus('saving');

    // Stuck guard: auto-reset if save takes too long
    if(_saveStuckGuard) clearTimeout(_saveStuckGuard);
    _saveStuckGuard = setTimeout(function(){
      if(_saveInProgress){
        _log('Save stuck timeout reached, resetting save state', 'error');
        _saveInProgress = false;
        setSyncStatus('error');
        // If there are queued saves, try again
        if(_saveQueue.length > 0){
          _processSaveQueue();
        }
      }
    }, _saveStuckTimeout);

    var payload = {
      message: 'Update data via web editor - ' + new Date().toLocaleString('zh-CN'),
      branch: GH_BRANCH
    };

    function doPut(sha){
      if(sha) payload.sha = sha;
      var putBody = { data: data, sha: sha, message: payload.message };
      return fetchWithTimeout(WORKER_API + '/api/v-ing-data', {
        method: 'PUT',
        headers: {
          'X-Password': _getWsPassword(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(putBody)
      }, 10000).then(function(res){
        if(res.status === 409){
          throw { type: 'conflict', message: 'SHA conflict (409)' };
        }
        if(!res.ok){
          throw { type: 'http', status: res.status, message: 'HTTP ' + res.status };
        }
        return res.json();
      });
    }

    function handleSuccess(json){
      ghLastAppliedDataTime = data.lastUpdated || _nowISO();
      ghLastSuccessfulSave = Date.now();
      _log('✓ Saved to D1 database');
      setSyncStatus('saved');

      // Update signatures to match saved data (prevents immediate re-render on verify)
      if(data.theme) _lastAppliedSignatures.theme = _getDataSignature(data.theme);
      if(data.streamers) _lastAppliedSignatures.streamers = _getDataSignature(data.streamers);
      if(data.operationLog) _lastAppliedSignatures.operationLog = _getDataSignature(data.operationLog);
      if(data.kanbanTasks) _lastAppliedSignatures.kanbanTasks = _getDataSignature(data.kanbanTasks);
      if(data.storyboardProjects) _lastAppliedSignatures.storyboardProjects = _getDataSignature(data.storyboardProjects);
      if(data.mindmap) _lastAppliedSignatures.mindmap = _getDataSignature(data.mindmap);
      if(data.lingxiaopaoAgent) _lastAppliedSignatures.lingxiaopaoAgent = _getDataSignature(data.lingxiaopaoAgent);
      if(data.vmiAgent) _lastAppliedSignatures.vmiAgent = _getDataSignature(data.vmiAgent);
      if(data.cgAgent) _lastAppliedSignatures.cgAgent = _getDataSignature(data.cgAgent);

      // Post-save verification: confirm data was saved correctly
      setTimeout(function(){
        _verifySave(data.lastUpdated);
      }, 500);

      setTimeout(function(){
        if(ghSyncStatus === 'saved') setSyncStatus('success');
      }, 500);
      _finishSave(true);
    }

    // Verify save by fetching from Worker API and comparing timestamps
    function _verifySave(expectedTimestamp){
      if(!expectedTimestamp) return;
      fetchWithTimeout(WORKER_API + '/api/v-ing-data?verify=' + Date.now(), {}, 5000)
        .then(function(res){
          if(!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        })
        .then(function(json){
          if(json.data && json.data.lastUpdated){
            if(json.data.lastUpdated >= expectedTimestamp){
              _log('✓ Save verified: remote data matches');
              // Update SHA from verified response
              if(json.sha) ghDataSHA = json.sha;
              // Reset backoff since we confirmed the connection works
              _refreshConsecutiveFailures = 0;
              _refreshCurrentInterval = _refreshBaseInterval;
            } else {
              _log('⚠ Save verification: remote data is older than expected', 'warn');
              // Try again after a short delay
              setTimeout(function(){
                _verifySave(expectedTimestamp);
              }, 3000);
            }
          }
        })
        .catch(function(err){
          _log('Save verification failed: ' + err.message, 'warn');
        });
    }

    function handleFailure(err){
      _log('Save failed: ' + (err.message || err), 'warn');

      // Handle 403 Forbidden: password missing or incorrect
      if(err.status === 403){
        _log('403 Forbidden — password missing or incorrect, prompting for password');
        sessionStorage.removeItem(WS_PWD_KEY);
        sessionStorage.removeItem(WS_LOCK_KEY);
        _saveInProgress = false;
        if(_saveStuckGuard) clearTimeout(_saveStuckGuard);
        _promptForPassword().then(function(){
          _executeSave(data);
        }).catch(function(){
          _log('Password input cancelled after 403, save failed', 'warn');
          setSyncStatus('error');
          _finishSave(false);
        });
        return;
      }

      if(err.type === 'conflict'){
        // 409 Conflict: fetch latest data, merge, then retry
        _log('409 conflict — fetching latest data and merging', 'warn');
        _fetchLatestAndMerge(data).then(function(mergedData){
          if(mergedData){
            _log('Merge successful, retrying save');
            // Use merged data for retry
            _retrySave(mergedData);
          } else {
            _log('Merge failed, falling back to retry with fresh SHA', 'warn');
            ghDataSHA = null;
            _retrySave(data);
          }
        }).catch(function(){
          ghDataSHA = null;
          _retrySave(data);
        });
        return;
      }

      // Other errors: retry with exponential backoff
      _retrySave(data);
    }

    // Execute PUT — D1 doesn't use SHA
    doPut(null).then(handleSuccess).catch(handleFailure);
  }

  function _retrySave(data){
    if(_saveRetryCount < _saveMaxRetries){
      _saveRetryCount++;
      var delay = Math.min(1000 * Math.pow(2, _saveRetryCount - 1), 8000);
      _log('Retry save #' + _saveRetryCount + ' in ' + delay + 'ms');
      setTimeout(function(){
        _executeSave(data);
      }, delay);
    } else {
      _log('Max retries (' + _saveMaxRetries + ') reached, save failed', 'error');
      setSyncStatus('error');
      _finishSave(false);
      _saveRetryCount = 0;
    }
  }

  function _finishSave(success){
    _saveInProgress = false;
    if(_saveStuckGuard){
      clearTimeout(_saveStuckGuard);
      _saveStuckGuard = null;
    }
    // If there are pending saves in the queue, process them
    if(_saveQueue.length > 0){
      _log('Processing ' + _saveQueue.length + ' queued save(s)');
      setTimeout(function(){ _processSaveQueue(); }, 500);
    }
  }

  // Fetch current SHA from Worker API
  function _fetchSHA(){
    return fetchWithTimeout(WORKER_API + '/api/v-ing-data', {}, 5000).then(function(res){
      if(!res.ok) throw new Error('SHA fetch HTTP ' + res.status);
      return res.json();
    }).then(function(json){ return json.sha; });
  }

  // Fetch latest data and merge with local changes
  function _fetchLatestAndMerge(localData){
    return fetchWithTimeout(WORKER_API + '/api/v-ing-data', {}, 5000).then(function(res){
      if(!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function(json){
      ghDataSHA = json.sha;
      var remoteData = json.data;

      // Merge strategy: use local data (more recent user edits) but
      // incorporate any remote-only fields we don't have
      var merged = JSON.parse(JSON.stringify(localData));

      // Keep remote lastUpdated if it's newer
      if(remoteData.lastUpdated && (!merged.lastUpdated || remoteData.lastUpdated > merged.lastUpdated)){
        // But our local changes are newer — keep our timestamp
        // Actually, we want to keep local changes authoritative
        // Just make sure structure is complete
      }

      // Merge streamers: per-streamer, use higher values (shoot/edit are counts that only go up)
      if(remoteData.streamers && merged.streamers){
        Object.keys(merged.streamers).forEach(function(key){
          if(remoteData.streamers[key]){
            // For numeric fields, take the max (safer merge)
            var localS = merged.streamers[key];
            var remoteS = remoteData.streamers[key];
            if(typeof localS.shoot === 'number' && typeof remoteS.shoot === 'number'){
              localS.shoot = Math.max(localS.shoot, remoteS.shoot);
            }
            if(typeof localS.edit === 'number' && typeof remoteS.edit === 'number'){
              localS.edit = Math.max(localS.edit, remoteS.edit);
            }
          }
        });
        // Add any streamers that exist only in remote
        Object.keys(remoteData.streamers).forEach(function(key){
          if(!merged.streamers[key]){
            merged.streamers[key] = remoteData.streamers[key];
          }
        });
      }

      // Merge operation logs: combine and deduplicate by date+time+action
      if(Array.isArray(remoteData.operationLog) && Array.isArray(merged.operationLog)){
        var seen = {};
        var combined = [];
        merged.operationLog.forEach(function(entry){
          var key = entry.date + '|' + entry.time + '|' + entry.action;
          if(!seen[key]){ seen[key] = true; combined.push(entry); }
        });
        remoteData.operationLog.forEach(function(entry){
          var key = entry.date + '|' + entry.time + '|' + entry.action;
          if(!seen[key]){ seen[key] = true; combined.push(entry); }
        });
        // Sort by date + time
        combined.sort(function(a, b){
          return (a.date + a.time).localeCompare(b.date + b.time);
        });
        merged.operationLog = combined;
      }

      // Update timestamp
      merged.lastUpdated = _nowISO();

      return merged;
    });
  }

  /* ================================================================
     Auto-refresh — Adaptive with exponential backoff
     v4.0 Deep Optimization:
     - Smart post-save fast verification (not just blind 90s wait)
     - Edit-mode: still checks for new data, just notifies
     - Page visibility: immediate refresh when tab becomes visible
     - Faster recovery from backoff
     ================================================================ */
  var _postSaveVerifyCount = 0;
  var _postSaveVerifyTimer = null;

  function startAutoRefresh(){
    if(_refreshTimer) clearInterval(_refreshTimer);
    _refreshCurrentInterval = _refreshBaseInterval;
    _refreshConsecutiveFailures = 0;

    // Refresh when page becomes visible again (user switched back to tab)
    document.addEventListener('visibilitychange', function(){
      if(!document.hidden && _isOnline){
        _log('Page visible — checking for updates');
        // Small delay to let browser settle
        setTimeout(function(){
          ghLoad({ background: true }).catch(function(){});
        }, 500);
      }
    });

    function tick(){
      var timeSinceSave = Date.now() - ghLastSaveTime;
      var timeSinceSuccessfulSave = Date.now() - ghLastSuccessfulSave;

      // Determine if we should refresh:
      // - Always allow if it's been > 30s since save (normal operation)
      // - During edit mode: still refresh, but ghLoad will handle it (notify only)
      // - Skip if save in progress
      // - Skip if page is hidden
      // - Skip if offline
      // - Skip during storyboard long-press
      var canRefresh = !_saveInProgress
        && !document.hidden
        && _isOnline
        && !window.__sbLongPressActive
        && timeSinceSave > 30000; // Shortened from 90s to 30s since we now have smart stale detection

      // Post-save fast verification: if save was in the last 30s, do quick checks
      if(!canRefresh && timeSinceSave <= 30000 && timeSinceSuccessfulSave > 2000 && !_saveInProgress){
        // In the post-save window, do a quick verification every 10s
        if(_postSaveVerifyCount < 3){
          _postSaveVerifyCount++;
          _log('Post-save verification check #' + _postSaveVerifyCount);
          ghLoad({ background: true }).catch(function(){});
        }
      }

      if(canRefresh){
        ghLoad({ background: true }).then(function(){
          // Success — reset backoff
          _refreshConsecutiveFailures = 0;
          if(_refreshCurrentInterval !== _refreshBaseInterval){
            _refreshCurrentInterval = _refreshBaseInterval;
            _log('Refresh backoff reset to ' + _refreshBaseInterval/1000 + 's');
            _restartRefreshTimer();
          }
        }).catch(function(){
          // Failure — increase backoff
          _refreshConsecutiveFailures++;
          var newInterval = Math.min(
            _refreshBaseInterval * Math.pow(1.4, _refreshConsecutiveFailures),
            _refreshMaxBackoff
          );
          if(newInterval !== _refreshCurrentInterval){
            _refreshCurrentInterval = Math.round(newInterval);
            _log('Refresh backoff: ' + _refreshConsecutiveFailures + ' failures, interval=' + Math.round(_refreshCurrentInterval/1000) + 's', 'warn');
            _restartRefreshTimer();
          }
        });
      }

      // Always schedule next tick (even if skipped this time)
      _scheduleNextTick();
    }

    function _scheduleNextTick(){
      if(_refreshTimer) clearTimeout(_refreshTimer);
      _refreshTimer = setTimeout(tick, _refreshCurrentInterval);
    }

    function _restartRefreshTimer(){
      _scheduleNextTick();
    }

    // Start first tick after initial delay
    _scheduleNextTick();
  }

  /* ================================================================
     Online / Offline Detection
     ================================================================ */
  function _initOnlineDetection(){
    if(_onlineHandlerBound) return;
    _onlineHandlerBound = true;

    window.addEventListener('online', function(){
      _isOnline = true;
      _log('Network online — resuming sync');
      if(ghSyncStatus === 'offline'){
        setSyncStatus('loading');
        ghLoad().catch(function(){
          setSyncStatus('offline');
        });
      }
      // Reset backoff on reconnection
      _refreshConsecutiveFailures = 0;
      _refreshCurrentInterval = _refreshBaseInterval;
    });

    window.addEventListener('offline', function(){
      _isOnline = false;
      _log('Network offline', 'warn');
      setSyncStatus('offline');
    });
  }

  // Initialize online detection early
  _initOnlineDetection();

  /* ---------- Loader ---------- */
  window.addEventListener('load',function(){
    var loader=document.getElementById('loader');
    if(loader){
      setTimeout(function(){loader.classList.add('hidden')},2100);
    }
  });
  // Fallback: hide loader after 3s no matter what
  setTimeout(function(){
    var l=document.getElementById('loader');
    if(l)l.classList.add('hidden');
  },3000);

  /* ---------- Element References ---------- */
  var html=document.documentElement;
  var nav=document.getElementById('nav');
  var main=document.getElementById('main');
  var themeToggle=document.getElementById('themeToggle');
  var langToggle=document.getElementById('langToggle');
  var langCurrent=document.getElementById('langCurrent');
  var menuToggle=document.getElementById('menuToggle');
  var mobileMenu=document.getElementById('mobileMenu');
  var navLinks=document.querySelectorAll('.nav-link, .mobile-link, [data-nav]');
  var views=document.querySelectorAll('.view');
  var contactForm=document.getElementById('contactForm');
  var formSuccess=document.getElementById('formSuccess');

  /* ---------- Theme Toggle ---------- */
  function initTheme(){
    var saved=localStorage.getItem('v-ing-theme');
    if(saved){
      html.setAttribute('data-theme',saved);
    }
  }

  function applyTheme(next){
    html.setAttribute('data-theme',next);
    localStorage.setItem('v-ing-theme',next);
    if(window.__vingData){
      window.__vingData.theme = next;
      ghSave(window.__vingData);
    }
    requestAnimationFrame(function(){ checkReveals(); });
    // Re-render QR code with theme-appropriate color
    setTimeout(updateQRTheme,50);
  }

  function toggleTheme(){
    applyTheme(html.getAttribute('data-theme')==='dark'?'light':'dark');
  }

  themeToggle.addEventListener('click',toggleTheme);
  initTheme();

  /* ---------- Refresh Button (force bypass iOS home-screen cache) ---------- */
  var refreshBtn=document.getElementById('refreshBtn');
  if(refreshBtn){
    refreshBtn.addEventListener('click',function(){
      // Force a hard reload that bypasses the HTTP cache (iOS web clip friendly)
      if(navigator.serviceWorker){
        navigator.serviceWorker.getRegistrations().then(function(regs){
          Promise.all(regs.map(function(r){return r.unregister();})).finally(function(){
            if(window.caches){
              caches.keys().then(function(keys){
                return Promise.all(keys.map(function(k){return caches.delete(k);}));
              }).finally(function(){ doHardReload(); });
            }else{ doHardReload(); }
          });
        });
      }else{
        doHardReload();
      }
    });
  }
  function doHardReload(){
    // Strip any previous _r param, then append a fresh timestamp to force
    // revalidation of the document itself (defeats iOS web-clip snapshot cache)
    var qs=location.search.replace(/[?&]_r=\d+/g,'');
    var prefix=qs.length>0 ? qs+'&' : '?';
    location.href=location.pathname+prefix+'_r='+Date.now()+location.hash;
  }

  /* ---------- Language Toggle ---------- */
  var lang=localStorage.getItem('v-ing-lang')||'zh';
  function applyLang(){
    html.setAttribute('data-lang',lang);
    html.lang = lang==='zh'?'zh-CN':'en';
    var label=lang==='zh'?'EN':'中';
    if(langCurrent)langCurrent.textContent=label;

    // Update all elements with data-cn / data-en
    var els=document.querySelectorAll('[data-cn][data-en]');
    els.forEach(function(el){
      var txt=lang==='zh'?el.getAttribute('data-cn'):el.getAttribute('data-en');
      if(el.tagName==='INPUT'||el.tagName==='TEXTAREA'){
        // handle placeholder
        var ph=lang==='zh'?el.getAttribute('data-cn-placeholder'):el.getAttribute('data-en-placeholder');
        if(ph)el.placeholder=ph;
      }else if(el.tagName==='OPTION'){
        el.textContent=txt;
    }else{
        el.textContent=txt;
      }
    });

    // Update placeholders
    var phEls=document.querySelectorAll('[data-cn-placeholder][data-en-placeholder]');
    phEls.forEach(function(el){
      var ph=lang==='zh'?el.getAttribute('data-cn-placeholder'):el.getAttribute('data-en-placeholder');
      el.placeholder=ph;
    });

    // Update document title
    document.title=lang==='zh'?'微影 V-ing | 影视创作工作室':'V-ing | Film & Video Creation Studio';

    // Update unified report top date
    updateUnifiedReportDate();

    // Vmi window / chat UI labels follow the language switch
    if(typeof aiOnLangChange==='function')aiOnLangChange();
  }

  /* ---------- Unified Report Date (top, centered) ---------- */
  function updateUnifiedReportDate(){
    var el=document.getElementById('unifiedReportDate');
    if(!el)return;
    var d=new Date();
    var zhWd=['周日','周一','周二','周三','周四','周五','周六'][d.getDay()];
    var enWd=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d.getDay()];
    var full=formatDate(d).full;
    var base=lang==='zh'?full+' '+zhWd:enWd+', '+full;
    var mLabel='';
    try{
      if(typeof reportLabel==='function' && typeof currentViewMonth==='string' && currentViewMonth){
        mLabel=reportLabel(currentViewMonth);
      }
    }catch(e){}
    el.textContent = mLabel ? (base + ' · ' + mLabel) : base;
  }
  function setLang(next){
    lang=next==='en'?'en':'zh';
    localStorage.setItem('v-ing-lang',lang);
    applyLang();
    // Sync to GitHub
    if(window.__vingData){
      window.__vingData.lang = lang;
      ghSave(window.__vingData);
    }
  }
  function toggleLang(){
    setLang(lang==='zh'?'en':'zh');
  }
  langToggle.addEventListener('click',toggleLang);
  applyLang();

  /* ---------- View Navigation (SPA) ---------- */
  var currentView='home';
  var isAnimating=false;

  // Remember each view's scroll position so #hash deep links reopen at the same
  // spot. The visited view itself is never persisted: every launch starts home.
  var VIEW_IDS=['home','about','works','collab','workspace','cg','contact'];
  var SCROLL_MAP_KEY='v-ing-view-scroll';
  var _restoreScrollY=null;

  function readScrollMap(){
    try{ return JSON.parse(localStorage.getItem(SCROLL_MAP_KEY))||{}; }catch(e){ return {}; }
  }
  function saveScrollFor(view){
    if(!view)return;
    try{
      var m=readScrollMap();
      m[view]=Math.max(0,Math.round(window.scrollY||0));
      localStorage.setItem(SCROLL_MAP_KEY,JSON.stringify(m));
    }catch(e){}
  }
  function savedScrollFor(view){
    var v=readScrollMap()[view];
    return (typeof v==='number')?v:null;
  }

  function switchView(target){
    if(target===currentView||isAnimating)return;
    isAnimating=true;
    var prevView=currentView;

    var oldView=document.getElementById('view-'+currentView);
    var newView=document.getElementById('view-'+target);
    var cinemaHero=document.querySelector('.cinema-hero');
    var cinemaLetterboxes=document.querySelectorAll('.cinema-letterbox');
    var cinemaCams=document.querySelectorAll('.cinema-cam');
    var cinemaScrollHint=document.querySelector('.cinema-scroll-hint');

    if(!newView)return;

    // Hide cinema hero when leaving home
    if(currentView==='home'&&target!=='home'&&cinemaHero){
      cinemaHero.style.transition='opacity .3s ease';
      cinemaHero.style.opacity='0';
      cinemaLetterboxes.forEach(function(el){
        el.style.transition='opacity .3s ease';
        el.style.opacity='0';
      });
      cinemaCams.forEach(function(el){
        el.style.transition='opacity .3s ease';
        el.style.opacity='0';
      });
      if(cinemaScrollHint){
        cinemaScrollHint.style.transition='opacity .3s ease';
        cinemaScrollHint.style.opacity='0';
      }
    }

    // Fade out current
    if(oldView){
      oldView.style.transition='opacity .22s ease, transform .22s ease';
      oldView.style.opacity='0';
      oldView.style.transform='translateY(-14px)';
    }

    setTimeout(function(){
      // Hide old, show new
      if(oldView){
        oldView.classList.remove('view-active');
        oldView.style.opacity='';
        oldView.style.transform='';
        oldView.style.transition='';
      }

      newView.classList.add('view-active');
      newView.style.opacity='0';
      newView.style.transform='translateY(14px)';

      // Show the workspace password lock TOGETHER with the view becoming
      // active, so protected content never flashes before the overlay
      // appears (previously added ~660ms later -> visible content flash on
      // mobile). The overlay's own opacity fade is skipped on entry so it is
      // fully opaque inside the fading view (otherwise the semi-transparent
      // overlay during its .4s fade would let the content show through).
      // The transition is restored right after so unlock still fades out.
      if(target==='workspace'&&!isWsUnlocked()&&wsLockOverlay){
        wsLockOverlay.style.transition='none';
        wsLockOverlay.classList.add('ws-lock-active');
        document.body.classList.add('ws-locked');
        startLockViewportSync();
        requestAnimationFrame(function(){ wsLockOverlay.style.transition=''; });
      }

      // Show cinema hero when entering home
      if(target==='home'&&cinemaHero){
        cinemaHero.style.opacity='1';
        cinemaLetterboxes.forEach(function(el){
          el.style.opacity='';
        });
        cinemaCams.forEach(function(el){
          el.style.opacity='';
        });
        if(cinemaScrollHint){
          cinemaScrollHint.style.opacity='';
        }
      }

      // Force reflow
      void newView.offsetWidth;

      // Animate in via rAF for smoother frame start
      requestAnimationFrame(function(){
        newView.style.transition='opacity .42s cubic-bezier(.25,.46,.45,.94), transform .42s cubic-bezier(.25,.46,.45,.94)';
        newView.style.opacity='1';
        newView.style.transform='translateY(0)';
      });

      // Update nav active states
      document.querySelectorAll('.nav-link, .mobile-link').forEach(function(link){
        link.classList.remove('active');
        if(link.getAttribute('data-nav')===target){
          link.classList.add('active');
        }
      });

      // Remember where the outgoing view was scrolled before leaving it
      if(window.scrollY>0)saveScrollFor(prevView);

      // Scroll to top — or to the remembered position when restoring the last
      // view on launch. Re-apply a few times because the async D1 data may
      // still be rendering and change the page height after the first attempt.
      if(_restoreScrollY!=null){
        var restoreY=_restoreScrollY;
        _restoreScrollY=null;
        window.scrollTo(0,restoreY);
        [400,900,1600].forEach(function(d){
          setTimeout(function(){ if(currentView===target)window.scrollTo(0,restoreY); },d);
        });
      }else{
        window.scrollTo({top:0,behavior:'auto'});
      }

      // Trigger reveals in new view
      setTimeout(function(){
        newView.style.transition='';
        newView.style.opacity='';
        newView.style.transform='';
        // Clear cinema hero inline styles after transition
        if(target==='home'&&cinemaHero){
          cinemaHero.style.transition='';
          cinemaHero.style.opacity='';
          cinemaLetterboxes.forEach(function(el){
            el.style.transition='';
            el.style.opacity='';
          });
          cinemaCams.forEach(function(el){
            el.style.transition='';
            el.style.opacity='';
          });
          if(cinemaScrollHint){
            cinemaScrollHint.style.transition='';
            cinemaScrollHint.style.opacity='';
          }
        }
        checkReveals();
        // Show workspace password lock if needed
        if(target==='workspace'&&!isWsUnlocked()){
          showWsLock();
        }
        // Reset collab sub-page state when entering collab view
        if(target==='collab'){
          showCollabHub();
        }
        isAnimating=false;
      },420);
    },240);

    currentView=target;

    // Pause cinema hero's infinite animations when not on home (saves GPU)
    document.body.classList.toggle('hero-paused', target!=='home');

    // Update URL hash
    if(history.replaceState){
      history.replaceState(null,'','#'+target);
    }
  }

  // Bind nav clicks
  document.querySelectorAll('[data-nav]').forEach(function(el){
    el.addEventListener('click',function(e){
      e.preventDefault();
      // Long-press on the logo enters the workspace; swallow the
      // synthesized click so it doesn't also bounce back to home.
      if(el.classList.contains('nav-logo') && _logoLongPressed){
        return;
      }
      var target=el.getAttribute('data-nav');
      switchView(target);
      // Close mobile menu
      mobileMenu.classList.remove('open');
      menuToggle.classList.remove('active');
    });
  });

  /* ---------- Logo Long-Press → Workspace ---------- */
  // 工作台入口已从导航隐藏，改为「长按顶部 logo」进入。
  // 已解锁会话：长按直接进入；未解锁：进入 workspace 视图后由现有密码锁拦截。
  // 长按期间无任何视觉反馈，仅在触发时给一次轻微震动（移动端）。
  var LOGO_LONG_PRESS_MS = 800;
  var _logoPressTimer = null;
  var _logoLongPressed = false;
  var _logoPressStartX = 0;
  var _logoPressStartY = 0;
  var navLogo = document.querySelector('.nav-logo');

  function _clearLogoPress(){
    if(_logoPressTimer){ clearTimeout(_logoPressTimer); _logoPressTimer = null; }
  }
  function _onLogoPressStart(e){
    if(e.button !== undefined && e.button !== 0) return;
    _logoLongPressed = false;
    var p = (e.touches && e.touches[0]) || e;
    _logoPressStartX = p.clientX;
    _logoPressStartY = p.clientY;
    if(_logoPressTimer) clearTimeout(_logoPressTimer);
    _logoPressTimer = setTimeout(function(){
      _logoLongPressed = true;
      _clearLogoPress();
      if(navigator.vibrate) navigator.vibrate(15);
      switchView('workspace');
    }, LOGO_LONG_PRESS_MS);
  }
  function _onLogoPressMove(e){
    if(!_logoPressTimer) return;
    var p = (e.touches && e.touches[0]) || e;
    if(Math.abs(p.clientX - _logoPressStartX) > 10 || Math.abs(p.clientY - _logoPressStartY) > 10){
      _clearLogoPress();
    }
  }
  function _onLogoPressEnd(){
    _clearLogoPress();
    if(_logoLongPressed){
      setTimeout(function(){ _logoLongPressed = false; }, 50);
    }
  }

  if(navLogo){
    navLogo.addEventListener('mousedown', _onLogoPressStart);
    navLogo.addEventListener('touchstart', _onLogoPressStart, { passive: true });
    navLogo.addEventListener('mousemove', _onLogoPressMove);
    navLogo.addEventListener('touchmove', _onLogoPressMove, { passive: true });
    navLogo.addEventListener('mouseup', _onLogoPressEnd);
    navLogo.addEventListener('touchend', _onLogoPressEnd);
    navLogo.addEventListener('touchcancel', _onLogoPressEnd);
    navLogo.addEventListener('mouseleave', _onLogoPressEnd);
    // Prevent the browser context menu / long-press image save on the logo
    navLogo.addEventListener('contextmenu', function(e){ e.preventDefault(); });
  }

  // Every visit starts from the home view. Only an explicit #hash deep link
  // (shared URL / hand-typed anchor) takes you straight to another view.
  function restoreViewOnLoad(){
    var hash=window.location.hash.replace('#','');
    if(hash&&VIEW_IDS.indexOf(hash)>-1&&hash!=='home'){
      _restoreScrollY=savedScrollFor(hash);
      switchView(hash);
    }
  }

  // Persist the current scroll when the app is backgrounded or closed (covers
  // swiping the PWA away, which never fires a normal unload path).
  function persistCurrentScroll(){ saveScrollFor(currentView); }
  window.addEventListener('pagehide',persistCurrentScroll);
  document.addEventListener('visibilitychange',function(){
    if(document.visibilityState==='hidden')persistCurrentScroll();
  });

  /* ---------- Mobile Menu ---------- */
  function closeMobileMenu(){
    menuToggle.classList.remove('active');
    mobileMenu.classList.remove('open');
  }
  menuToggle.addEventListener('click',function(){
    menuToggle.classList.toggle('active');
    mobileMenu.classList.toggle('open');
  });
  // Tapping anywhere outside the nav (e.g. a blank area of the page) closes the
  // mobile menu. Without this the menu could only be dismissed via the toggle.
  document.addEventListener('click',function(e){
    if(!mobileMenu.classList.contains('open'))return;
    if(e.target.closest('#nav'))return;
    closeMobileMenu();
  });

  /* ---------- Nav Scroll Effect ---------- */
  var scrollTicking=false;
  window.addEventListener('scroll',function(){
    if(!scrollTicking){
      requestAnimationFrame(function(){
        var y=window.scrollY;
        if(y>20){
          nav.classList.add('scrolled');
        }else{
          nav.classList.remove('scrolled');
        }
        scrollTicking=false;
      });
      scrollTicking=true;
    }
  });

  /* ---------- Reveal Animations (IntersectionObserver) ---------- */
  var revealObserver;
  function setupReveal(){
    if('IntersectionObserver' in window){
      revealObserver=new IntersectionObserver(function(entries){
        entries.forEach(function(entry){
          if(entry.isIntersecting){
            entry.target.classList.add('visible');
            // Trigger counter if it has one
            var numEl=entry.target.querySelector('.stat-num, .num[data-target]');
            if(!numEl){
              // Maybe the element itself is a counter
              if(entry.target.classList.contains('stat-num')||entry.target.hasAttribute('data-target')){
                numEl=entry.target;
              }
            }
            if(numEl&&!numEl.dataset.counted){
              animateCounter(numEl);
              numEl.dataset.counted='1';
            }
            revealObserver.unobserve(entry.target);
          }
        });
      },{threshold:0.15,rootMargin:'0px 0px -60px 0px'});

      observeReveals();
    }else{
      // Fallback: show everything
      document.querySelectorAll('.reveal').forEach(function(el){
        el.classList.add('visible');
      });
      document.querySelectorAll('[data-target]').forEach(function(el){
        animateCounter(el);
      });
    }
  }

  function observeReveals(){
    if(!revealObserver)return;
    document.querySelectorAll('.reveal:not(.visible)').forEach(function(el){
      revealObserver.observe(el);
    });
  }

  function checkReveals(){
    // Re-observe for newly shown views
    observeReveals();
  }

  /* ---------- Animated Counters ---------- */
  function animateCounter(el){
    var target=parseInt(el.getAttribute('data-target'),10)||0;
    var suffix=el.getAttribute('data-suffix')||'';
    var duration=1600;
    var start=performance.now();
    var startVal=0;

    // Determine if we need to format large numbers
    function format(n){
      if(target>=1000){
        return (n/1000).toFixed(1).replace(/\.0$/,'')+'k';
      }
      return Math.floor(n).toString();
    }

    function step(now){
      var progress=Math.min((now-start)/duration,1);
      // Ease: cubic-bezier ease-out
      var eased=1-Math.pow(1-progress,3);
      var val=startVal+(target-startVal)*eased;

      // For display: if target >= 1000, show as is with suffix
      if(target>=1000){
        el.textContent=Math.floor(val).toLocaleString()+suffix;
      }else{
        el.textContent=Math.floor(val)+suffix;
      }

      if(progress<1){
        requestAnimationFrame(step);
      }else{
        // Final value
        if(target>=1000){
          el.textContent=target.toLocaleString()+suffix;
        }else{
          el.textContent=target+suffix;
        }
      }
    }
    requestAnimationFrame(step);
  }

  /* ---------- Hero Parallax ---------- */
  var heroVisual=document.querySelector('.visual-frame');
  if(heroVisual&&window.matchMedia('(pointer:fine)').matches){
    var hero=document.querySelector('.hero');
    if(hero){
      hero.addEventListener('mousemove',function(e){
        var rect=hero.getBoundingClientRect();
        var x=(e.clientX-rect.left)/rect.width-0.5;
        var y=(e.clientY-rect.top)/rect.height-0.5;
        heroVisual.style.transform='translate('+(-x*12)+'px,'+(-y*12)+'px) rotate('+(x*2)+'deg)';
      });
      hero.addEventListener('mouseleave',function(){
        heroVisual.style.transform='';
      });
    }
  }

  /* ---------- Contact Form ---------- */
  if(contactForm){
    contactForm.addEventListener('submit',function(e){
      e.preventDefault();
      // Simulate submit
      var btn=contactForm.querySelector('button[type="submit"]');
      var origText=btn.textContent;
      btn.textContent=lang==='zh'?'发送中...':'Sending...';
      btn.disabled=true;

      setTimeout(function(){
        btn.textContent=origText;
        btn.disabled=false;
        contactForm.reset();
        if(formSuccess){
          formSuccess.style.display='block';
          setTimeout(function(){
            formSuccess.style.display='none';
          },4000);
        }
      },1200);
    });
  }

  /* ---------- Smooth Anchor Links in Footer ---------- */
  document.querySelectorAll('.footer a[data-nav]').forEach(function(el){
    el.addEventListener('click',function(e){
      e.preventDefault();
      switchView(el.getAttribute('data-nav'));
    });
  });

  /* ---------- Keyboard Navigation ---------- */
  document.addEventListener('keydown',function(e){
    // ESC closes mobile menu
    if(e.key==='Escape'&&mobileMenu.classList.contains('open')){
      mobileMenu.classList.remove('open');
      menuToggle.classList.remove('active');
    }
  });

  /* ---------- Team Card Expand ---------- */
  var teamCard=document.getElementById('teamCard');
  var teamCardHead=document.getElementById('teamCardHead');
  if(teamCard&&teamCardHead){
    teamCardHead.addEventListener('click',function(e){
      // Don't toggle when clicking the contact button inside detail
      if(e.target.closest('.team-contact-btn'))return;
      teamCard.classList.toggle('expanded');
    });
  }

  /* ---------- Workspace Password Lock ---------- */
  // SECURITY FIX v6.0 (2026-10-19): HARDCODED PASSWORD REMOVED.
  // Previously `var WS_PASSWORD='Vikyi'` lived right here — anyone
  // could View Source → copy the exact secret → PUT arbitrary data
  // via /api/v-ing-data. Client-side password checks are now
  // REMOVED entirely. The server is the single source of truth;
  // the workspace lock overlay is a UX gate only (no real auth).
  var WS_LOCK_KEY='v_ing_ws_unlocked';
  var WS_PWD_KEY='v_ing_ws_pwd';
  var wsLockOverlay=document.getElementById('wsLockOverlay');
  var wsLockDots=document.getElementById('wsLockDots');
  var wsLockError=document.getElementById('wsLockError');
  var wsLockInput='';

  // MOBILE FIX: size the lock overlay to the VISUAL viewport so the
  // centered card stays above the on-screen keyboard. Without this, focusing
  // the password input makes the browser pan the page and the lock screen
  // appears to jump up from the bottom (felt as stutter). Only active while
  // the lock is shown; no effect on desktop (height stays 100vh).
  var _vvLockListener=null;
  function _syncLockViewport(){
    if(!wsLockOverlay)return;
    var vv=window.visualViewport;
    if(vv&&vv.height)wsLockOverlay.style.height=vv.height+'px';
  }
  function startLockViewportSync(){
    if(!window.visualViewport||!wsLockOverlay)return;
    _syncLockViewport();
    if(!_vvLockListener){
      _vvLockListener=function(){_syncLockViewport();};
      window.visualViewport.addEventListener('resize',_vvLockListener);
      window.visualViewport.addEventListener('scroll',_vvLockListener);
    }
  }
  function stopLockViewportSync(){
    if(window.visualViewport&&_vvLockListener){
      window.visualViewport.removeEventListener('resize',_vvLockListener);
      window.visualViewport.removeEventListener('scroll',_vvLockListener);
    }
    _vvLockListener=null;
    if(wsLockOverlay)wsLockOverlay.style.height='';
  }

  function _getWsPassword(){
    return sessionStorage.getItem(WS_PWD_KEY)||'';
  }

  function isWsUnlocked(){
    return sessionStorage.getItem(WS_LOCK_KEY)==='1';
  }
  function showWsLock(){
    if(wsLockOverlay)wsLockOverlay.classList.add('ws-lock-active');
    // PERF: pause the full-screen animated blur blobs while the opaque
    // lock overlay covers them (they are invisible but still costly).
    document.body.classList.add('ws-locked');
    startLockViewportSync();
    wsLockInput='';
    hideWsLockError();
    setTimeout(function(){
      var inp=document.getElementById('wsLockTextInput');
      if(inp){ inp.value=''; inp.focus(); }
    },100);
  }
  function hideWsLock(){
    if(wsLockOverlay)wsLockOverlay.classList.remove('ws-lock-active');
    document.body.classList.remove('ws-locked');
    stopLockViewportSync();
    sessionStorage.setItem(WS_LOCK_KEY,'1');
    sessionStorage.setItem(WS_PWD_KEY,wsLockInput);
    if(typeof aiWinAfterUnlock==='function')aiWinAfterUnlock();
    setTimeout(function(){checkReveals()},100);
  }
  function showWsLockError(msg){
    if(!wsLockError)return;
    wsLockError.textContent=msg;
    wsLockError.classList.add('show');
    var card=wsLockOverlay.querySelector('.ws-lock-card');
    if(card){
      card.classList.add('shake');
      setTimeout(function(){ card.classList.remove('shake'); },500);
    }
    setTimeout(function(){
      hideWsLockError();
      wsLockInput='';
      var inp=document.getElementById('wsLockTextInput');
      if(inp){ inp.value=''; inp.focus(); }
    },800);
  }
  function hideWsLockError(){
    if(wsLockError){
      wsLockError.classList.remove('show');
    }
  }
  // SECURITY v7.0: validate the workspace-lock password SERVER-SIDE via
  // /api/v-ing-verify so the lock actually rejects wrong passwords, without
  // embedding the secret in client code (the old hardcoded WS_PASSWORD leak).
  // Resolves to { ok } / { ok:false, rateLimited } or rejects on network error.
  function _verifyWsPassword(pwd){
    return fetchWithTimeout(WORKER_API + '/api/v-ing-verify', {
      method: 'POST',
      headers: { 'X-Password': pwd, 'Content-Type': 'application/json' },
      body: '{}'
    }, 8000).then(function(res){
      if(res.status === 403){ return { ok: false }; }
      if(res.status === 429){ return { ok: false, rateLimited: true }; }
      if(!res.ok){ throw new Error('verify HTTP ' + res.status); }
      return res.json();
    });
  }

  function handleWsLockSubmit(){
    var inp=document.getElementById('wsLockTextInput');
    if(!inp)return;
    var pwd=inp.value;
    if(!pwd){
      showWsLockError(lang==='zh'?'请输入内容':'Please enter something');
      return;
    }
    var btn=wsLockOverlay?wsLockOverlay.querySelector('.ws-lock-submit'):null;
    if(btn)btn.disabled=true;
    _verifyWsPassword(pwd).then(function(r){
      if(btn)btn.disabled=false;
      if(r&&r.ok){
        // Correct password — unlock and persist it for this session so later
        // PUT saves don't re-prompt.
        wsLockInput=pwd;
        sessionStorage.setItem(WS_PWD_KEY, wsLockInput);
        hideWsLock();
        return;
      }
      if(r&&r.rateLimited){
        showWsLockError(lang==='zh'?'尝试次数过多，请稍后再试':'Too many attempts, please try again later');
      }else{
        showWsLockError(lang==='zh'?'密码错误，请重试':'Wrong password, try again');
      }
      inp.value='';
      inp.focus();
    }).catch(function(){
      if(btn)btn.disabled=false;
      showWsLockError(lang==='zh'?'验证失败，请检查网络后重试':'Verification failed, please retry');
    });
  }
  // Submit on Enter or button click
  document.addEventListener('keydown',function(e){
    if(!wsLockOverlay||!wsLockOverlay.classList.contains('ws-lock-active'))return;
    if(e.key==='Enter'){
      e.preventDefault();
      handleWsLockSubmit();
    }
  });
  if(wsLockOverlay){
    wsLockOverlay.addEventListener('click',function(e){
      var btn=e.target.closest('.ws-lock-submit');
      if(btn){
        handleWsLockSubmit();
      }
    });
  }

  /* ---------- App Mode Detection (PWA standalone) ---------- */
  var isAppMode=(window.matchMedia&&window.matchMedia('(display-mode: standalone)').matches)||window.navigator.standalone===true;
  if(isAppMode){
    document.documentElement.setAttribute('data-app','1');
    var cardTabBtn=document.querySelector('.seg-btn[data-ws-tab="card"]');
    if(cardTabBtn)cardTabBtn.style.display='none';
  }

  /* ---------- Workspace: Segmented Control & Sub-pages ---------- */
  var wsTabs=document.getElementById('wsTabs');
  var segIndicator=document.getElementById('segIndicator');
  var wsPanels={
    unified:document.getElementById('ws-panel-unified'),
    storyboard:document.getElementById('ws-panel-storyboard'),
    console:document.getElementById('ws-panel-console'),
    agent:document.getElementById('ws-panel-agent'),
    card:document.getElementById('ws-panel-card'),
    settings:document.getElementById('ws-panel-settings')
  };
  var collabHub=document.getElementById('collabHub');
  var wsSubpages=document.querySelectorAll('.ws-subpage');
  var wsBackBtns=document.querySelectorAll('.ws-back-btn');
  var collabCards=document.querySelectorAll('[data-collab-target]');

  function switchWsTab(tab){
    // 「计划表」已并入「影视创作」面板，旧入口统一路由到影视创作的计划表子视图
    var sbView='';
    if(tab==='plan'){ sbView='plan'; tab='storyboard'; }
    // Update buttons
    document.querySelectorAll('.seg-btn[data-ws-tab]').forEach(function(btn){
      btn.classList.remove('active');
      if(btn.getAttribute('data-ws-tab')===tab)btn.classList.add('active');
    });
    // Move indicator
    if(segIndicator){
      segIndicator.classList.remove('seg-right','seg-pos-1','seg-pos-2','seg-pos-3','seg-pos-4','seg-pos-5','seg-pos-6','seg-pos-7','seg-pos-8');
      var pos = {'unified':1,'storyboard':2,'console':3,'agent':4,'card':5,'settings':6}[tab] || 1;
      segIndicator.classList.add('seg-pos-'+pos);
    }
    // Switch panels
    Object.keys(wsPanels).forEach(function(key){
      if(!wsPanels[key])return;
      if(key===tab){
        wsPanels[key].classList.add('ws-panel-active');
      }else{
        wsPanels[key].classList.remove('ws-panel-active');
      }
    });
    // Force reveal all elements in the newly shown panel immediately
    if(wsPanels[tab]){
      wsPanels[tab].querySelectorAll('.reveal').forEach(function(el){
        el.classList.add('visible');
      });
    }
    // 影视创作面板：应用内部子视图（计划表 / 影视创作）
    if(sbView) switchSbView(sbView);
    if(tab==='storyboard'){
      var sbPane=document.querySelector('.sb-view-active');
      if(sbPane){
        sbPane.querySelectorAll('.reveal').forEach(function(el){ el.classList.add('visible'); });
      }
      if(document.querySelector('.sb-view-active[data-sb-pane="mm"]')){
        // 心智图之前处于隐藏状态，首次显示后需要重算尺寸
        setTimeout(function(){ try{ window.dispatchEvent(new Event('resize')); }catch(e){} }, 120);
      }
    }
    // Animate rings when switching to unified
    if(tab==='unified'){
      var unifiedWrap=document.getElementById('unified-report-wrap');
      if(unifiedWrap){
        var unifiedPanelEl=document.getElementById('ws-panel-unified');
        if(unifiedPanelEl){
          unifiedPanelEl.querySelectorAll('.reveal').forEach(function(el){
            el.classList.add('visible');
          });
        }
        setTimeout(function(){animateRingsInContainer(unifiedWrap)},300);
      }
    }
    // Initialize QR codes when switching to card panel (only once)
    if(tab==='card'){
      if(!_qrReady)setTimeout(initCustomQR,200);
      if(!_veQRReady)setTimeout(initVeCardQR,250);
    }
    // Settings panel holds the key config, voice config and long-term memories
    if(tab==='settings'){
      vmiLoadKeyStatus();
      vmiLoadVoiceStatus();
      aiLoadMemories(wsMemoryList);
    }
    // Trigger reveals
    setTimeout(function(){checkReveals()},100);
    // Smooth scroll to workspace tabs area
    var wsTabsEl=document.getElementById('wsTabs');
    if(wsTabsEl){
      var rect=wsTabsEl.getBoundingClientRect();
      var targetY=window.scrollY+rect.top-80;
      if(Math.abs(window.scrollY-targetY)>20){
        window.scrollTo({top:targetY,behavior:'auto'});
      }
    }
  }

  /* 影视创作面板内部子视图：计划表 / 影视创作 */
  var wsSubTabs=document.getElementById('wsSubTabs');
  function switchSbView(view){
    document.querySelectorAll('.seg-btn[data-sb-view]').forEach(function(btn){
      btn.classList.toggle('active', btn.getAttribute('data-sb-view')===view);
    });
    document.querySelectorAll('.sb-view').forEach(function(pane){
      pane.classList.toggle('sb-view-active', pane.getAttribute('data-sb-pane')===view);
    });
    var active=document.querySelector('.sb-view[data-sb-pane="'+view+'"]');
    if(active){
      active.querySelectorAll('.reveal').forEach(function(el){ el.classList.add('visible'); });
    }
    setTimeout(function(){ checkReveals(); }, 80);
    if(view==='mm'){
      // 心智图从隐藏切到显示后需要重算尺寸
      setTimeout(function(){ try{ window.dispatchEvent(new Event('resize')); }catch(e){} }, 80);
      // 切到影视创作时立即拉一次云端数据，保证看到最新内容
      if(typeof window.__ghCheckNow === 'function') setTimeout(window.__ghCheckNow, 60);
    }
  }
  if(wsSubTabs){
    wsSubTabs.addEventListener('click', function(e){
      var btn=e.target.closest('.seg-btn[data-sb-view]');
      if(btn) switchSbView(btn.getAttribute('data-sb-view'));
    });
  }

  function showCollabHub(){
    if(collabHub)collabHub.style.display='';
    wsSubpages.forEach(function(sp){sp.classList.remove('ws-subpage-active')});
    // Re-observe reveals
    setTimeout(function(){checkReveals()},100);
  }

  function showSubPage(target){
    if(collabHub)collabHub.style.display='none';
    wsSubpages.forEach(function(sp){sp.classList.remove('ws-subpage-active')});
    var sub=document.getElementById('ws-sub-'+target);
    if(sub){
      sub.classList.add('ws-subpage-active');
      // Smooth scroll: prefer workspace tabs, fallback to collab view head
      var scrollTarget=document.getElementById('wsTabs');
      if(!scrollTarget){
        scrollTarget=document.querySelector('#view-collab .section-head');
      }
      if(scrollTarget){
        var rect=scrollTarget.getBoundingClientRect();
        var targetY=window.scrollY+rect.top-80;
        if(Math.abs(window.scrollY-targetY)>20){
          window.scrollTo({top:targetY,behavior:'auto'});
        }
      }
      // Trigger reveals in sub-page
      setTimeout(function(){checkReveals()},100);
      // Animate rings in sub-page
      setTimeout(function(){animateRingsInContainer(sub)},300);
    }
  }

  if(wsTabs){
    wsTabs.addEventListener('click',function(e){
      var btn=e.target.closest('.seg-btn');
      if(btn){
        switchWsTab(btn.getAttribute('data-ws-tab'));
      }
    });
  }

  /* ---------- Workspace: AI Assistant (DeepSeek) ---------- */
  // The DeepSeek key never reaches the browser: this panel posts the
  // conversation to /api/v-ing-ai, which authenticates with the workspace
  // password (X-Password) and streams the completion back.
  var aiChatLog=document.getElementById('aiChatLog');
  var aiChatInput=document.getElementById('aiChatInput');
  var aiChatSendBtn=document.getElementById('aiChatSend');
  var aiChatStatus=document.getElementById('aiChatStatus');
  var aiChatEmpty=document.getElementById('aiChatEmpty');
  var aiFab=document.getElementById('aiFab');
  var aiDock=document.getElementById('aiDock');
  var aiDockClose=document.getElementById('aiDockClose');
  var aiDockUnlock=document.getElementById('aiDockUnlock');
  var aiUndoBtn=document.getElementById('aiUndoBtn');
  var wsMemoryList=document.getElementById('wsMemoryList');
  var wsMemoryClear=document.getElementById('wsMemoryClear');
  var wsChatClear=document.getElementById('wsChatClear');
  var wsChatHint=document.getElementById('wsChatHint');
  var vmiKeyStatus=document.getElementById('vmiKeyStatus');
  var vmiKeyInput=document.getElementById('vmiKeyInput');
  var vmiBaseUrlInput=document.getElementById('vmiBaseUrlInput');
  var vmiModelInput=document.getElementById('vmiModelInput');
  var vmiModelSelect=document.getElementById('vmiModelSelect');
  var vmiModelCustomRow=document.getElementById('vmiModelCustomRow');
  var vmiModelOptions=[]; // 最近一次从服务端拿到的可选模型列表
  var vmiKeySave=document.getElementById('vmiKeySave');
  var vmiKeyClear=document.getElementById('vmiKeyClear');
  var vmiVoiceStatus=document.getElementById('vmiVoiceStatus');
  var vmiVoiceSecretId=document.getElementById('vmiVoiceSecretId');
  var vmiVoiceSecretKey=document.getElementById('vmiVoiceSecretKey');
  var vmiVoiceRegion=document.getElementById('vmiVoiceRegion');
  var vmiVoiceSelect=document.getElementById('vmiVoiceSelect');
  var vmiVoiceAuto=document.getElementById('vmiVoiceAuto');
  var vmiVoiceSave=document.getElementById('vmiVoiceSave');
  var vmiVoiceClear=document.getElementById('vmiVoiceClear');
  var aiMessages=[];
  var aiBusy=false;
  var aiDockOpen=false;
  var aiChatLoaded=false;
  var aiChatSaveTimer=null;

  /* ---------- AI Provider（DeepSeek / GPT） ---------- */
  // 服务商只存前端偏好，Key 仍在云端；切换后聊天与设置面板同步生效。
  var AI_PROVIDER_KEY='ving-ai-provider';
  var aiProvider='deepseek';
  try{
    var _storedProvider=localStorage.getItem(AI_PROVIDER_KEY);
    if(_storedProvider==='openai'||_storedProvider==='deepseek')aiProvider=_storedProvider;
  }catch(e){}
  var aiProviderBtns=document.querySelectorAll('[data-ai-provider]');

  function aiProviderLabel(p){
    return (p||aiProvider)==='openai'?'GPT':'DeepSeek';
  }

  function aiApplyProviderUI(){
    aiProviderBtns.forEach(function(btn){
      var on=btn.getAttribute('data-ai-provider')===aiProvider;
      btn.classList.toggle('active',on);
      btn.setAttribute('aria-pressed',on?'true':'false');
    });
  }

  function aiSetProvider(p,skipReload){
    aiProvider=(p==='openai')?'openai':'deepseek';
    try{ localStorage.setItem(AI_PROVIDER_KEY,aiProvider); }catch(e){}
    aiApplyProviderUI();
    if(!skipReload){
      try{ vmiModelOptions=[]; }catch(e){}
      vmiLoadKeyStatus();
    }
  }

  aiProviderBtns.forEach(function(btn){
    btn.addEventListener('click',function(){
      var next=btn.getAttribute('data-ai-provider');
      if(next===aiProvider)return;
      aiSetProvider(next);
      aiSetStatus((lang==='zh'?'已切换为 ':'Switched to ')+aiProviderLabel());
    });
  });
  aiApplyProviderUI();

  function aiRefreshLockState(){
    if(!aiDock)return;
    aiDock.classList.toggle('ai-dock-locked',!isWsUnlocked());
  }

  function aiOpenDock(){
    if(!aiDock)return;
    aiDockOpen=true;
    aiDock.classList.add('open');
    aiDock.setAttribute('aria-hidden','false');
    if(aiFab){
      aiFab.classList.add('active');
      aiFab.setAttribute('aria-expanded','true');
    }
    aiRefreshLockState();
    if(typeof aiWinHandleOpen==='function')aiWinHandleOpen();
    aiLoadChat();
    aiLoadVoicePref();
    // Only auto-focus on pointer devices — on phones this would pop the
    // keyboard immediately and cover the conversation.
    if(isWsUnlocked()&&window.matchMedia&&window.matchMedia('(pointer:fine)').matches){
      setTimeout(function(){ if(aiChatInput)aiChatInput.focus(); },260);
    }
  }

  function aiCloseDock(){
    if(!aiDock)return;
    aiDockOpen=false;
    aiDock.classList.remove('open');
    aiDock.setAttribute('aria-hidden','true');
    if(aiFab){
      aiFab.classList.remove('active');
      aiFab.setAttribute('aria-expanded','false');
    }
    if(typeof aiWinHandleClose==='function')aiWinHandleClose(false);
  }

  function aiScrollToEnd(){
    if(aiChatLog)aiChatLog.scrollTop=aiChatLog.scrollHeight;
  }

  function aiIsNearBottom(){
    if(!aiChatLog)return true;
    return (aiChatLog.scrollHeight-aiChatLog.scrollTop-aiChatLog.clientHeight)<64;
  }

  /* ---------- AI conversation history ---------- */
  // The transcript lives in D1 behind /api/v-ing-ai-chat, so a refresh or a
  // different device picks the conversation back up. Only plain user/assistant
  // text is stored — tool-call plumbing never leaves the browser.
  var AI_CHAT_MAX_MESSAGES=80;
  var AI_CHAT_MAX_CHARS=48000;
  var AI_CHAT_MAX_MESSAGE_CHARS=12000;

  function aiChatPayload(){
    var all=[];
    for(var i=0;i<aiMessages.length;i++){
      var m=aiMessages[i];
      if(!m||(m.role!=='user'&&m.role!=='assistant'))continue;
      if(typeof m.content!=='string'||!m.content)continue;
      var content=m.content.length>AI_CHAT_MAX_MESSAGE_CHARS
        ? m.content.slice(0,AI_CHAT_MAX_MESSAGE_CHARS)+'\n…（内容过长，已截断保存）'
        : m.content;
      all.push({role:m.role,content:content});
    }
    // Keep the newest turns only, capped on both count and characters so the
    // restored conversation still fits the /api/v-ing-ai-chat limits.
    var out=[];
    var total=0;
    for(var j=all.length-1;j>=0;j--){
      var msg=all[j];
      if(out.length&&(out.length>=AI_CHAT_MAX_MESSAGES||total+msg.content.length>AI_CHAT_MAX_CHARS))break;
      out.unshift(msg);
      total+=msg.content.length;
    }
    while(out.length&&out[0].role!=='user')out.shift();
    return out;
  }

  function aiClearBubbles(){
    if(!aiChatLog)return;
    var nodes=aiChatLog.querySelectorAll('.ai-msg-item,.ai-msg,.ai-action');
    for(var i=nodes.length-1;i>=0;i--){
      if(nodes[i].parentNode)nodes[i].parentNode.removeChild(nodes[i]);
    }
  }

  function aiRenderHistory(items){
    aiMessages=items||[];
    aiClearBubbles();
    aiMessages.forEach(function(m){
      if(m.role==='user')aiAddBubble('user',m.content);
      else if(m.content)aiAddBubble('assistant',m.content);
    });
    if(aiChatEmpty)aiChatEmpty.style.display=aiMessages.length?'none':'';
  }

  function aiLoadChat(){
    if(aiChatLoaded||!aiChatLog)return;
    if(!isWsUnlocked())return;
    var pwd=_getWsPassword();
    if(!pwd)return;
    aiChatLoaded=true;
    fetch(WORKER_API+'/api/v-ing-ai-chat',{headers:{'X-Password':pwd}}).then(function(res){
      if(!res.ok)throw new Error(res.status===403?'auth':'http');
      return res.json();
    }).then(function(data){
      var items=(data&&data.messages)||[];
      if(!items.length)return;
      // Don't clobber anything typed while the request was in flight.
      if(aiMessages.length)return;
      aiRenderHistory(items);
      aiScrollToEnd();
    }).catch(function(){
      aiChatLoaded=false;
    });
  }

  function aiPersistChatNow(){
    if(aiChatSaveTimer){clearTimeout(aiChatSaveTimer);aiChatSaveTimer=null;}
    if(!isWsUnlocked())return;
    var pwd=_getWsPassword();
    if(!pwd)return;
    try{
      fetch(WORKER_API+'/api/v-ing-ai-chat',{
        method:'POST',
        headers:{'Content-Type':'application/json','X-Password':pwd},
        body:JSON.stringify({messages:aiChatPayload()}),
        keepalive:true
      }).catch(function(){});
    }catch(e){}
  }

  function aiPersistChat(){
    if(!isWsUnlocked())return;
    if(aiChatSaveTimer)clearTimeout(aiChatSaveTimer);
    aiChatSaveTimer=setTimeout(function(){
      aiChatSaveTimer=null;
      aiPersistChatNow();
    },600);
  }

  function aiClearChat(done){
    var pwd=_getWsPassword();
    if(!pwd){ if(done)done(false); return; }
    if(aiChatSaveTimer){clearTimeout(aiChatSaveTimer);aiChatSaveTimer=null;}
    fetch(WORKER_API+'/api/v-ing-ai-chat',{method:'DELETE',headers:{'X-Password':pwd}}).then(function(res){
      if(!res.ok)throw new Error('http');
      aiMessages=[];
      aiClearBubbles();
      if(aiChatEmpty)aiChatEmpty.style.display='';
      aiChatLoaded=true;
      if(done)done(true);
    }).catch(function(){ if(done)done(false); });
  }

  /* ---------- AI long-term memory panel ---------- */
  // Memories live in D1 behind /api/v-ing-ai-memory. The browser only ever
  // sees the distilled text — never the model key.
  function aiMemoryMessage(text, list){
    if(!list)return;
    list.innerHTML='';
    var el=document.createElement('div');
    el.className='ai-memory-empty';
    el.textContent=text;
    list.appendChild(el);
  }

  function aiMemoryRequest(method,query,body){
    var pwd=_getWsPassword();
    if(!pwd)return Promise.reject(new Error('auth'));
    var opts={method:method,headers:{'X-Password':pwd}};
    if(body){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(body);}
    return fetch(WORKER_API+'/api/v-ing-ai-memory'+(query||''),opts).then(function(res){
      if(!res.ok)throw new Error(res.status===403?'auth':'http');
      return res.json();
    });
  }

  function aiRenderMemories(items, list){
    if(!list)return;
    list.innerHTML='';
    if(!items||!items.length){
      aiMemoryMessage(lang==='zh'
        ? '还没有记忆。聊几句后我会自动记住重要信息。'
        : 'No memories yet. I will remember important details as we talk.', list);
      return;
    }
    items.forEach(function(it){
      var row=document.createElement('div');
      row.className='ai-memory-item';
      var span=document.createElement('span');
      span.className='ai-memory-item-text';
      span.textContent=it.content;
      var del=document.createElement('button');
      del.type='button';
      del.className='ai-memory-del';
      del.setAttribute('aria-label',lang==='zh'?'删除':'Delete');
      del.textContent='×';
      del.addEventListener('click',function(){ aiDeleteMemory(it.id, list); });
      row.appendChild(span);
      row.appendChild(del);
      list.appendChild(row);
    });
  }

  function aiMemoryFail(err, list){
    var auth=err&&err.message==='auth';
    aiMemoryMessage(auth
      ? (lang==='zh'?'密码已失效，请重新解锁。':'Session expired. Unlock again.')
      : (lang==='zh'?'记忆读取失败，请稍后重试。':'Could not load memory. Try again.'), list);
  }

  function aiLoadMemories(list){
    if(!list)return;
    aiMemoryMessage('…', list);
    aiMemoryRequest('GET','').then(function(d){
      aiRenderMemories(d.memories, list);
    }).catch(function(err){ aiMemoryFail(err, list); });
  }

  function aiDeleteMemory(id, list){
    aiMemoryRequest('DELETE','?id='+encodeURIComponent(id)).then(function(d){
      aiRenderMemories(d.memories, list);
    }).catch(function(err){ aiMemoryFail(err, list); });
  }

  function aiClearAllMemories(list){
    if(!list)return;
    var ok=window.confirm(lang==='zh'
      ? '确定清空全部长期记忆？此操作不可撤销。'
      : 'Clear all long-term memories? This cannot be undone.');
    if(!ok)return;
    aiMemoryRequest('DELETE','?all=1').then(function(d){
      aiRenderMemories(d.memories, list);
    }).catch(function(err){ aiMemoryFail(err, list); });
  }

  /* ---------- Vmi settings (API key) ---------- */
  // The key is written straight to D1 through /api/v-ing-ai-config. The
  // response only contains a mask, so the plaintext never comes back here.
  function vmiConfigRequest(method,body,extraQuery){
    var pwd=_getWsPassword();
    if(!pwd)return Promise.reject(new Error('auth'));
    var opts={method:method,headers:{'X-Password':pwd}};
    if(body){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(body);}
    return fetch(WORKER_API+'/api/v-ing-ai-config?provider='+encodeURIComponent(aiProvider)+(extraQuery||''),opts).then(function(res){
      if(!res.ok)throw new Error(res.status===403?'auth':'http');
      return res.json();
    });
  }

  function vmiSetStatus(text,kind){
    if(!vmiKeyStatus)return;
    vmiKeyStatus.textContent=text;
    vmiKeyStatus.className='vmi-settings-status'+(kind?' '+kind:'');
  }

  function vmiRenderKeyStatus(d,prefix){
    if(!vmiKeyStatus)return;
    var zh=lang==='zh';
    var label=aiProviderLabel();
    var extra='';
    if(d){
      if(d.model)extra+=(zh?' · 模型 ':' · model ')+d.model;
      if(d.baseUrl)extra+=(zh?' · 接口 ':' · URL ')+d.baseUrl;
      else if(d.defaultBaseUrl)extra+=(zh?' · 官方接口':' · official API');
    }
    if(!d||!d.hasKey){
      vmiSetStatus(zh?'当前（'+label+'）：尚未配置 Key，Vmi 无法回复。':'Current ('+label+'): no key configured, Vmi cannot reply.','error');
      return;
    }
    var when='';
    if(d.updatedAt){
      try{
        when=(zh?' · ':' · ')+new Date(d.updatedAt).toLocaleString(zh?'zh-CN':'en-US');
      }catch(e){}
    }
    var mid=d.source==='custom'
      ? (zh?'自定义 Key':'custom key')
      : (zh?'环境变量 Key':'environment key');
    vmiSetStatus((prefix?prefix+' ':'')+(zh?'当前（'+label+'）：使用':'Current ('+label+'): using')+' '+mid+'（'+d.masked+'）'+extra+when,'ok');
  }

  function vmiBuildModelSelect(current){
    if(!vmiModelSelect)return;
    var zh=lang==='zh';
    var list=vmiModelOptions.slice();
    if(current && list.indexOf(current)===-1)list.unshift(current);
    while(vmiModelSelect.firstChild)vmiModelSelect.removeChild(vmiModelSelect.firstChild);
    var defOpt=document.createElement('option');
    defOpt.value='';
    defOpt.textContent=zh?'默认模型':'Default model';
    vmiModelSelect.appendChild(defOpt);
    list.forEach(function(m){
      var o=document.createElement('option');
      o.value=m;
      o.textContent=m;
      vmiModelSelect.appendChild(o);
    });
    var customOpt=document.createElement('option');
    customOpt.value='__custom__';
    customOpt.textContent=zh?'自定义模型…':'Custom model…';
    vmiModelSelect.appendChild(customOpt);
    if(current&&current!==''){
      vmiModelSelect.value=current;
      if(vmiModelCustomRow)vmiModelCustomRow.style.display='none';
    }else{
      vmiModelSelect.value='';
      if(vmiModelCustomRow)vmiModelCustomRow.style.display='none';
    }
  }

  function vmiFillConfigInputs(d){
    if(!d)return;
    try{
      if(vmiBaseUrlInput&&document.activeElement!==vmiBaseUrlInput)vmiBaseUrlInput.value=d.baseUrl||'';
      if(Array.isArray(d.models))vmiModelOptions=d.models.slice();
      var cur=d.customModel||'';
      vmiBuildModelSelect(cur);
      if(vmiModelInput&&document.activeElement!==vmiModelInput)vmiModelInput.value=cur;
    }catch(e){}
  }

  function vmiLoadKeyStatus(){
    if(!vmiKeyStatus)return;
    vmiSetStatus(lang==='zh'?'正在读取…':'Loading…','');
    vmiConfigRequest('GET','').then(function(d){
      vmiFillConfigInputs(d);
      vmiRenderKeyStatus(d);
      // 可选模型列表单独异步拉取（中转站要请求其 /models，可能略慢）
      vmiConfigRequest('GET','','&models=1').then(function(d2){
        if(d2&&Array.isArray(d2.models)){vmiModelOptions=d2.models.slice();}
        var ae=document.activeElement;
        if(ae!==vmiBaseUrlInput&&ae!==vmiModelInput&&ae!==vmiModelSelect){
          vmiBuildModelSelect((d2&&d2.customModel)||d.customModel||'');
        }
      }).catch(function(){});
    }).catch(function(err){
      var auth=err&&err.message==='auth';
      vmiSetStatus(auth
        ? (lang==='zh'?'密码已失效，请重新解锁。':'Session expired. Unlock again.')
        : (lang==='zh'?'读取失败，请稍后重试。':'Could not load. Try again.'),'error');
    });
  }

  function vmiSelectedModel(){
    var model='';
    if(vmiModelSelect){
      if(vmiModelSelect.value==='__custom__')model=(vmiModelInput?(vmiModelInput.value||''):'').trim();
      else model=vmiModelSelect.value;
    }else{
      model=(vmiModelInput?(vmiModelInput.value||''):'').trim();
    }
    return model;
  }

  if(vmiModelSelect){
    vmiModelSelect.addEventListener('change',function(){
      var v=vmiModelSelect.value;
      if(v==='__custom__'){
        if(vmiModelCustomRow)vmiModelCustomRow.style.display='';
        if(vmiModelInput)vmiModelInput.focus();
      }else{
        if(vmiModelCustomRow)vmiModelCustomRow.style.display='none';
        if(vmiModelInput)vmiModelInput.value=v;
      }
    });
  }

  function vmiSaveKey(){
    if(!vmiKeyInput)return;
    var key=(vmiKeyInput.value||'').trim();
    var base=(vmiBaseUrlInput?(vmiBaseUrlInput.value||''):'').trim();
    var model=vmiSelectedModel();
    if(key && key.length<8){
      vmiSetStatus(lang==='zh'?'请输入完整的 API Key。':'Enter a complete API key.','error');
      return;
    }
    if(base && !/^https:\/\/[^\s]+$/i.test(base)){
      vmiSetStatus(lang==='zh'?'接口地址需以 https:// 开头的完整网址（如 https://www.678api.ai/v1）。':'Base URL must be a full https:// URL (e.g. https://www.678api.ai/v1).','error');
      return;
    }
    if(model && !/^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,63}$/.test(model)){
      vmiSetStatus(lang==='zh'?'模型名称格式不对（仅支持字母、数字和 . _ : / -）。':'Invalid model name (letters, digits and . _ : / - only).','error');
      return;
    }
    vmiSetStatus(lang==='zh'?'正在保存…':'Saving…','');
    var payload={provider:aiProvider,baseUrl:base,model:model};
    if(key)payload.apiKey=key;
    vmiConfigRequest('POST',payload).then(function(d){
      if(vmiKeyInput)vmiKeyInput.value='';
      vmiFillConfigInputs(d);
      vmiRenderKeyStatus(d,lang==='zh'?'已保存。':'Saved.');
      // 接口地址/Key 可能变了，刷新可选模型列表
      vmiConfigRequest('GET','','&models=1').then(function(d2){
        if(d2&&Array.isArray(d2.models)){
          vmiModelOptions=d2.models.slice();
          vmiFillConfigInputs(d2);
        }
      }).catch(function(){});
    }).catch(function(err){
      var auth=err&&err.message==='auth';
      vmiSetStatus(auth
        ? (lang==='zh'?'密码已失效，请重新解锁。':'Session expired. Unlock again.')
        : (lang==='zh'?'保存失败，请检查 Key、接口地址和模型后重试。':'Save failed. Check the key, base URL and model.'),'error');
    });
  }

  function vmiClearKey(){
    var label=aiProviderLabel();
    var ok=window.confirm(lang==='zh'
      ? '清除 '+label+' 的自定义 Key，改用云端环境变量中的 Key？'
      : 'Remove the custom '+label+' key and fall back to the environment key?');
    if(!ok)return;
    vmiConfigRequest('DELETE','').then(function(d){
      vmiRenderKeyStatus(d,lang==='zh'?'已清除。':'Removed.');
    }).catch(function(err){
      var auth=err&&err.message==='auth';
      vmiSetStatus(auth
        ? (lang==='zh'?'密码已失效，请重新解锁。':'Session expired. Unlock again.')
        : (lang==='zh'?'清除失败，请稍后重试。':'Remove failed. Try again.'),'error');
    });
  }

  /* ---------- Vmi settings (voice / Tencent Cloud TTS) ---------- */
  var AI_VOICE_AUTO_KEY='ving-vmi-voice-auto';
  var AI_VOICE_DEFAULT=101001;
  var aiVoiceId=AI_VOICE_DEFAULT;
  var aiVoiceAuto=false;
  var aiAudio=null;
  var aiAudioUrl='';
  var aiAudioUnlocked=false;
  var aiAudioCtx=null;
  // 100ms of silence — used to unlock audio on iOS inside the user gesture.
  var AI_SILENT_WAV='data:audio/wav;base64,UklGRmQGAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YUAGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  try{ aiVoiceAuto=localStorage.getItem(AI_VOICE_AUTO_KEY)==='1'; }catch(e){}
  if(vmiVoiceAuto)vmiVoiceAuto.checked=aiVoiceAuto;

  function vmiVoiceRequest(method,body){
    var pwd=_getWsPassword();
    if(!pwd)return Promise.reject(new Error('auth'));
    var opts={method:method,headers:{'X-Password':pwd}};
    if(body){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(body);}
    return fetch(WORKER_API+'/api/v-ing-voice-config',opts).then(function(res){
      if(!res.ok)throw new Error(res.status===403?'auth':'http');
      return res.json();
    });
  }

  function vmiSetVoiceStatus(text,kind){
    if(!vmiVoiceStatus)return;
    vmiVoiceStatus.textContent=text;
    vmiVoiceStatus.className='vmi-settings-status'+(kind?' '+kind:'');
  }

  function vmiVoiceLabel(id){
    if(!vmiVoiceSelect)return String(id);
    var opt=vmiVoiceSelect.querySelector('option[value="'+id+'"]');
    return opt?opt.textContent.replace(/^\d+\s*·\s*/,''):String(id);
  }

  function vmiRenderVoiceStatus(d,prefix){
    if(!vmiVoiceStatus)return;
    var zh=lang==='zh';
    if(d&&d.voiceId){
      aiVoiceId=parseInt(d.voiceId,10)||aiVoiceId;
      if(vmiVoiceSelect)vmiVoiceSelect.value=String(aiVoiceId);
    }
    if(d&&d.region&&vmiVoiceRegion&&!vmiVoiceRegion.value)vmiVoiceRegion.value=d.region;
    if(!d||!d.hasKey){
      vmiSetVoiceStatus(zh
        ? '当前：尚未配置腾讯云凭据，试听与朗读不可用。'
        : 'Current: no Tencent Cloud credentials, audition and speech are unavailable.','error');
      return;
    }
    var mid=d.source==='custom'
      ? (zh?'自定义凭据':'custom credentials')
      : (zh?'环境变量凭据':'environment credentials');
    vmiSetVoiceStatus((prefix?prefix+' ':'')+(zh?'当前：使用':'Current: using')+' '+mid+
      '（'+d.masked+' · '+d.region+' · '+(zh?'音色 ':'voice ')+vmiVoiceLabel(aiVoiceId)+'）','ok');
  }

  function vmiLoadVoiceStatus(){
    if(!vmiVoiceStatus)return;
    vmiSetVoiceStatus(lang==='zh'?'正在读取…':'Loading…','');
    vmiVoiceRequest('GET','').then(function(d){
      vmiRenderVoiceStatus(d);
    }).catch(function(err){
      var auth=err&&err.message==='auth';
      vmiSetVoiceStatus(auth
        ? (lang==='zh'?'密码已失效，请重新解锁。':'Session expired. Unlock again.')
        : (lang==='zh'?'读取失败，请稍后重试。':'Could not load. Try again.'),'error');
    });
  }

  function vmiSaveVoice(){
    var secretId=(vmiVoiceSecretId?vmiVoiceSecretId.value:'').trim();
    var secretKey=(vmiVoiceSecretKey?vmiVoiceSecretKey.value:'').trim();
    var region=(vmiVoiceRegion?vmiVoiceRegion.value:'').trim().toLowerCase()||'ap-guangzhou';
    var voiceId=vmiVoiceSelect?(parseInt(vmiVoiceSelect.value,10)||AI_VOICE_DEFAULT):AI_VOICE_DEFAULT;
    var zh=lang==='zh';
    if(secretId&&(secretId.length<10||/\s/.test(secretId))){
      vmiSetVoiceStatus(zh?'SecretId 格式不对，应以 AKID 开头且不含空格。':'SecretId looks wrong — it should start with AKID and contain no spaces.','error');
      return;
    }
    if(secretKey&&(secretKey.length<10||/\s/.test(secretKey))){
      vmiSetVoiceStatus(zh?'SecretKey 格式不对，请粘贴完整的 SecretKey。':'SecretKey looks wrong. Paste the complete key.','error');
      return;
    }
    if(!/^[a-z0-9-]{2,30}$/.test(region)){
      vmiSetVoiceStatus(zh?'区域格式不对，例如 ap-guangzhou。':'Region looks wrong, e.g. ap-guangzhou.','error');
      return;
    }
    vmiSetVoiceStatus(zh?'正在保存…':'Saving…','');
    vmiVoiceRequest('POST',{secretId:secretId,secretKey:secretKey,region:region,voiceId:voiceId}).then(function(d){
      if(vmiVoiceSecretId)vmiVoiceSecretId.value='';
      if(vmiVoiceSecretKey)vmiVoiceSecretKey.value='';
      vmiRenderVoiceStatus(d,zh?'已保存。':'Saved.');
    }).catch(function(err){
      var auth=err&&err.message==='auth';
      vmiSetVoiceStatus(auth
        ? (zh?'密码已失效，请重新解锁。':'Session expired. Unlock again.')
        : (zh?'保存失败：首次配置需要同时填写 SecretId 和 SecretKey。':'Save failed: the first setup needs both SecretId and SecretKey.'),'error');
    });
  }

  function vmiClearVoice(){
    var ok=window.confirm(lang==='zh'
      ? '清除腾讯云凭据？清除后试听与朗读将不可用。'
      : 'Remove the Tencent Cloud credentials? Audition and speech will stop working.');
    if(!ok)return;
    vmiVoiceRequest('DELETE','').then(function(d){
      vmiRenderVoiceStatus(d,lang==='zh'?'已清除。':'Removed.');
    }).catch(function(err){
      var auth=err&&err.message==='auth';
      vmiSetVoiceStatus(auth
        ? (lang==='zh'?'密码已失效，请重新解锁。':'Session expired. Unlock again.')
        : (lang==='zh'?'清除失败，请稍后重试。':'Remove failed. Try again.'),'error');
    });
  }

  // Strip markdown so the voice does not read out asterisks and brackets.
  function aiPlainText(text){
    return String(text||'')
      .replace(/```[\s\S]*?```/g,' ')
      .replace(/`([^`]*)`/g,'$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g,' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g,'$1')
      .replace(/[*#_~>|]/g,'')
      .replace(/^\s*[-+]\s+/gm,'')
      .replace(/\s+/g,' ')
      .trim()
      .slice(0,600);
  }

  function aiEnsureAudio(){
    if(aiAudio)return aiAudio;
    aiAudio=new Audio();
    aiAudio.setAttribute('playsinline','');
    aiAudio.setAttribute('webkit-playsinline','');
    aiAudio.preload='auto';
    return aiAudio;
  }

  // iOS/Safari only start playback that begins inside a user gesture. Unlock
  // by resuming a Web Audio context AND playing a silent clip on the same tap.
  function aiUnlockAudio(){
    var el=aiEnsureAudio();
    if(aiAudioUnlocked)return;
    try{
      var AC=window.AudioContext||window.webkitAudioContext;
      if(AC&&!aiAudioCtx){ aiAudioCtx=new AC(); }
      if(aiAudioCtx&&aiAudioCtx.state==='suspended'){ aiAudioCtx.resume(); }
    }catch(e){}
    try{
      el.muted=true;
      el.src=AI_SILENT_WAV;
      var p=el.play();
      var done=function(){
        try{ el.pause(); el.currentTime=0; }catch(e){}
        el.muted=false;
        aiAudioUnlocked=true;
      };
      if(p&&typeof p.then==='function'){ p.then(done).catch(function(){ el.muted=false; }); }
      else{ done(); }
    }catch(e){ el.muted=false; }
  }

  function aiVoiceErrText(res, d){
    var zh=lang==='zh';
    d=d||{};
    if(res.status===403)return zh?'工作台密码已失效，请重新解锁。':'Session expired. Unlock the workspace again.';
    if(res.status===503){
      if(d.error==='Voice not configured')return zh?'还没配置腾讯云凭据，请到「设置 → 语音」保存 SecretId / SecretKey。':'Tencent credentials missing. Save them in Settings → Voice.';
      if(d.error==='Invalid voice key')return zh?'腾讯云凭据无效'+(d.code?'（'+d.code+'）':'')+'，请检查 SecretId / SecretKey。':'Invalid Tencent key'+(d.code?' ('+d.code+')':'')+'. Check SecretId / SecretKey.';
      if(d.error==='Voice quota exceeded')return zh?'免费额度用完或未领取'+(d.code?'（'+d.code+'）':'')+'，请到腾讯云控制台检查。':'Quota exceeded'+(d.code?' ('+d.code+')':'')+'. Check Tencent console.';
      return zh?'语音凭据未配置或无效，请检查设置。':'Voice credentials missing or invalid. Check Settings.';
    }
    if(res.status===502){
      if(d.code)return zh?'语音合成失败（'+d.code+'）'+(d.message?'：'+d.message:'') :'Voice synthesis failed ('+d.code+')'+(d.message?': '+d.message:'');
      return zh?'语音合成服务暂时不可用。':'Voice synthesis unavailable.';
    }
    if(res.status===429)return zh?'请求太频繁，稍后再试。':'Too many requests. Try again later.';
    return zh?'语音朗读失败（'+res.status+'）。':'Speech failed ('+res.status+').';
  }

  function aiSpeak(text){
    if(!aiVoiceAuto)return;
    var pwd=_getWsPassword();
    if(!pwd)return;
    var plain=aiPlainText(text);
    if(!plain)return;
    fetch(WORKER_API+'/api/v-ing-tts?voice='+aiVoiceId+'&text='+encodeURIComponent(plain),{
      headers:{'X-Password':pwd}
    }).then(function(res){
      if(!res.ok){
        return res.json().catch(function(){return {};}).then(function(d){
          aiSetStatus(aiVoiceErrText(res,d));
          throw new Error('http');
        });
      }
      return res.blob();
    }).then(function(blob){
      if(!blob.size){ aiSetStatus(lang==='zh'?'音频为空，稍后再试。':'Empty audio. Try again.'); return; }
      var el=aiEnsureAudio();
      if(aiAudioUrl)URL.revokeObjectURL(aiAudioUrl);
      aiAudioUrl=URL.createObjectURL(blob);
      el.src=aiAudioUrl;
      el.play().catch(function(){
        // Mobile may still block; surface a hint so it isn't a silent failure.
        aiSetStatus(lang==='zh'?'浏览器拦截了播放，请再发一条消息重试。':'Playback blocked. Send another message to retry.');
      });
    }).catch(function(e){ /* status already surfaced */ });
  }

  // Load the chosen voice once so auto-speak works before opening Settings.
  function aiLoadVoicePref(){
    if(!isWsUnlocked())return;
    var pwd=_getWsPassword();
    if(!pwd)return;
    fetch(WORKER_API+'/api/v-ing-voice-config',{headers:{'X-Password':pwd}}).then(function(res){
      if(!res.ok)throw new Error('http');
      return res.json();
    }).then(function(d){
      var id=d&&parseInt(d.voiceId,10);
      if(id)aiVoiceId=id;
    }).catch(function(){});
  }

  function aiSetStatus(msg){
    if(!aiChatStatus)return;
    aiChatStatus.textContent=msg||'';
    aiChatStatus.classList.toggle('show',!!msg);
  }

  function aiErrorText(kind,err){
    var zh=lang==='zh';
    if(kind==='auth')return zh?'密码已失效，请重新解锁工作台。':'Session expired. Please unlock the workspace again.';
    if(kind==='rate')return zh?'请求太频繁，请稍后再试。':'Too many requests, please try again shortly.';
    if(kind==='busy')return zh?'服务暂时繁忙，请稍后重试。':'The service is temporarily busy. Please try again shortly.';
    if(kind==='config')return zh?aiProviderLabel()+' 的 API Key 无效或未配置，请到「工作台 → 设置」更换。':'The '+aiProviderLabel()+' API key is missing or invalid. Update it in Workspace → Settings.';
    if(kind==='model'){
      var d=(err&&err.detail)?' '+err.detail:'';
      return zh?'当前模型不可用，请到「工作台 → 设置」更换模型，或检查接口地址与令牌分组。'+d:'The current model is unavailable. Pick another model in Workspace → Settings, or check the base URL and token group.'+d;
    }
    if(kind==='network')return zh?'网络连接异常，请检查网络后重试。':'Network connection failed. Check your network and retry.';
    if(kind==='timeout')return zh?'请求超时，请稍后重试。':'The request timed out. Please try again.';
    if(kind==='parse')return zh?'返回内容解析失败，请重试。':'Failed to parse the response. Please retry.';
    if(kind==='empty')return zh?'模型没有返回内容，请重试。':'The model returned an empty reply. Please retry.';
    if(kind==='interrupted')return zh?'回复生成中断，请重试。':'The reply was interrupted. Please retry.';
    if(kind==='content_filter')return zh?'回复内容被模型安全策略过滤，已保留可显示部分。':'The reply was filtered by the model safety policy; the visible part was kept.';
    if(kind==='truncated')return zh?'回复较长，已达到自动续写上限，当前内容可能未完整。':'The reply reached the automatic continuation limit and may be incomplete.';
    if(kind==='tool_limit')return zh?'连续工具调用已达上限，未能生成最终回复。':'Tool-call rounds reached the limit before a final reply could be generated.';
    if(kind==='bad_request')return zh?'请求内容异常，请检查后重试。':'The request was rejected as invalid. Please check and retry.';
    if(kind==='canceled')return zh?'已取消生成。':'Generation canceled.';
    return zh?'出现未知错误，请稍后重试。':'An unknown error occurred. Please try again.';
  }

  /* ---------- Vmi request diagnostics / retry / cancel helpers ---------- */
  // Idle (no SSE activity) timeout. Kept as an idle watchdog rather than a
  // total-duration cap, so long but active answers are never killed. 60s gives
  // slow reasoning / relay first tokens more room while still bounding stalls.
  var AI_REQUEST_IDLE_TIMEOUT_MS=60000;
  var AI_MAX_AUTO_RETRIES=2;
  var AI_RETRY_BASE_DELAY_MS=800;
  // Unified budget for automatic length continuations + partial recovery
  // continuations per user turn. Bounded to prevent infinite loops/cost.
  var AI_MAX_CONTINUATIONS=2;
  var AI_CONTINUATION_TAIL_CHARS=2500;
  var AI_TOOL_RESULT_MAX_CHARS=6000;
  // Context limits mirrored from functions/api/v-ing-ai.js. The browser trims
  // before every request so long conversations/tool results don't hit 400s.
  var AI_REQUEST_MAX_MESSAGES=80;
  var AI_REQUEST_MAX_TOTAL_CHARS=48000;
  var AI_REQUEST_MAX_MESSAGE_CHARS=12000;
  var aiLogBuffer=[];
  var aiSessionMemId='';
  var aiActiveRequest=null;
  var aiActiveTurnCancel=null;
  var aiPageIsUnloading=false;
  var aiStopBtn=document.getElementById('aiStopBtn');

  function aiGetTimeoutMs(){
    try{
      if((location.hostname==='localhost'||location.hostname==='127.0.0.1')&&Number(window.__VMI_TEST_TIMEOUT_MS)>=300){
        return Number(window.__VMI_TEST_TIMEOUT_MS);
      }
    }catch(e){}
    return AI_REQUEST_IDLE_TIMEOUT_MS;
  }
  function aiGetMaxContinuations(){
    try{
      if((location.hostname==='localhost'||location.hostname==='127.0.0.1')&&window.__VMI_MAX_CONTINUATIONS!=null){
        var v=Number(window.__VMI_MAX_CONTINUATIONS);
        if(isFinite(v)&&v>=0&&v<=5)return Math.floor(v);
      }
    }catch(e){}
    return AI_MAX_CONTINUATIONS;
  }
  function aiGetSessionId(){
    var k='ving-vmi-session-id';
    try{
      var v=sessionStorage.getItem(k);
      if(v&&/^[A-Za-z0-9_-]{6,80}$/.test(v))return v;
      v='sess_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
      sessionStorage.setItem(k,v);
      return v;
    }catch(e){
      if(!aiSessionMemId)aiSessionMemId='sess_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
      return aiSessionMemId;
    }
  }
  function aiNewRequestId(){
    return 'req_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
  }
  function aiSanitizeLogText(v,maxLen){
    var s=String(v==null?'':v);
    s=s.replace(/sk-[A-Za-z0-9_-]{8,}/g,'sk-***');
    s=s.replace(/Bearer\s+[A-Za-z0-9._-]+/gi,'Bearer ***');
    s=s.replace(/\s+/g,' ').trim();
    return maxLen?s.slice(0,maxLen):s;
  }
  function aiLogEvent(level,fields){
    try{
      fields=fields||{};
      var entry={
        ts:new Date().toISOString(),
        source:'client',
        level:level||'error',
        sessionId:aiGetSessionId(),
        requestId:fields.requestId||'',
        apiStatus:fields.apiStatus==null?null:fields.apiStatus,
        errorType:fields.errorType||'',
        errorMessage:aiSanitizeLogText(fields.errorMessage||'',200),
        durationMs:fields.durationMs==null?null:fields.durationMs,
        upstreamStatus:fields.upstreamStatus==null?null:fields.upstreamStatus,
        attempt:fields.attempt==null?null:fields.attempt,
        model:fields.model||'',
        provider:fields.provider||aiProvider,
        page:(typeof currentView==='string'?currentView:''),
        visibility:(typeof document!=='undefined'&&document.visibilityState)?document.visibilityState:'',
        finishReason:fields.finishReason||'',
        stage:fields.stage||'',
        continuationCount:fields.continuationCount==null?null:fields.continuationCount,
        recovered:fields.recovered===true,
        sawDone:typeof fields.sawDone==='boolean'?fields.sawDone:null,
        maxTokens:fields.maxTokens==null?null:fields.maxTokens,
        actualModel:fields.actualModel||''
      };
      aiLogBuffer.push(entry);
      if(aiLogBuffer.length>80)aiLogBuffer.shift();
      try{ window.__vmiLogBuffer=aiLogBuffer; }catch(e){}
      if(level==='error')console.error('[vmi-ai]',entry);
      else console.warn('[vmi-ai]',entry);
      // Forward sanitized diagnostics to the same-origin log endpoint. Only
      // IDs / status / error codes / finish reasons are sent — never message
      // content or keys. Normal stop replies are not forwarded to avoid noise.
      var forward=level==='error'||!!fields.errorType||((fields.continuationCount||0)>0)||(!!fields.finishReason&&fields.finishReason!=='stop');
      if(forward&&typeof fetch==='function'){
        try{
          fetch(WORKER_API+'/api/v-ing-ai-log',{
            method:'POST',
            headers:{'Content-Type':'text/plain;charset=UTF-8'},
            body:JSON.stringify(entry),
            keepalive:true
          }).catch(function(){});
        }catch(e){}
      }
    }catch(e){}
  }
  function aiMkError(kind,props){
    var e=new Error(kind);
    e.kind=kind;
    if(props){
      for(var k in props){
        if(Object.prototype.hasOwnProperty.call(props,k))e[k]=props[k];
      }
    }
    return e;
  }
  function aiIsRetryableKind(kind){
    return kind==='network'||kind==='timeout'||kind==='busy'||kind==='empty'||kind==='interrupted';
  }
  function aiClassifyHttp(status,json,headers){
    var code=(json&&typeof json.error==='string')?json.error:'';
    var detail=(json&&json.detail)?String(json.detail):'';
    var upstreamStatus=null;
    try{
      var us=headers&&headers.get?headers.get('X-Upstream-Status'):null;
      if(us!=null&&us!==''){ var n=parseInt(us,10); if(isFinite(n))upstreamStatus=n; }
    }catch(e){}
    var retryAfter=0;
    if(json&&Number(json.retryAfter)>0)retryAfter=Number(json.retryAfter);
    else{
      try{
        var ra=headers&&headers.get?headers.get('Retry-After'):null;
        if(ra&&Number(ra)>0)retryAfter=Number(ra);
      }catch(e){}
    }
    var kind='unknown',retryable=false;
    if(status===403||code==='Unauthorized'){ kind='auth'; }
    else if(code==='Invalid key'||code==='AI not configured'){ kind='config'; }
    else if(code==='Model unavailable'){ kind='model'; }
    else if(status===429||code==='Too many requests'||code==='Upstream busy'){ kind='busy'; retryable=true; }
    else if(code==='Upstream timeout'){ kind='timeout'; retryable=true; }
    else if(code==='Upstream error'||code==='Upstream unavailable'){ kind='busy'; retryable=true; }
    else if(code==='Upstream rejected request'){ kind='bad_request'; detail=detail||code; }
    else if(status===409||code==='Duplicate request'){ kind='busy'; retryable=false; }
    else if(status===408||status===504){ kind='timeout'; retryable=true; }
    else if(status>=500){ kind='busy'; retryable=true; }
    else if(status===401){ kind='config'; }
    else if(status===400||status===413||status===415||status===422){ kind='bad_request'; detail=detail||code; }
    else if(code&&/^(Invalid |Message |Conversation |Too many|Payload )/.test(code)){ kind='bad_request'; }
    return aiMkError(kind,{
      apiStatus:status,
      upstreamStatus:upstreamStatus,
      detail:aiSanitizeLogText(detail,160),
      errorCode:code||('http_'+status),
      retryable:retryable,
      retryAfter:retryAfter
    });
  }
  function aiNormalizeError(err){
    err=err||{};
    var name=err.name||'';
    var kind=err.kind||'';
    if(err.canceled||(name==='AbortError'&&err.canceled===true)){
      kind='canceled';
    }else if(name==='AbortError'){
      kind=err.timedOut?'timeout':'canceled';
      if(!err.timedOut)err.canceled=true;
    }else if(!kind){
      if(name==='TypeError'||/failed to fetch|networkerror|network error|load failed|fetch failed/i.test(String(err.message||''))){
        kind='network';
      }else if(err.message==='parse'){
        kind='parse';
      }else if(err.message==='empty'){
        kind='empty';
      }else if(err.message==='interrupted'){
        kind='interrupted';
      }else if(err.message==='upstream'){
        kind='busy';
      }else if(err.message==='auth'||err.message==='rate'||err.message==='config'||err.message==='model'){
        kind=err.message==='rate'?'busy':err.message;
      }else{
        kind='unknown';
      }
    }
    var retryable=(typeof err.retryable==='boolean')?err.retryable:aiIsRetryableKind(kind);
    if(kind==='canceled'||kind==='auth'||kind==='config'||kind==='model'||kind==='parse'||kind==='bad_request'||kind==='content_filter'||kind==='truncated'||kind==='tool_limit')retryable=false;
    return {
      kind:kind,
      retryable:retryable,
      canceled:!!err.canceled||kind==='canceled',
      detail:err.detail||'',
      apiStatus:(err.apiStatus==null?null:err.apiStatus),
      upstreamStatus:(err.upstreamStatus==null?null:err.upstreamStatus),
      errorCode:err.errorCode||'',
      errorMessage:aiSanitizeLogText(err.detail||err.message||kind,200),
      retryAfter:Number(err.retryAfter)||0
    };
  }
  function aiSetTurnState(state){
    try{ if(aiDock)aiDock.setAttribute('data-vmi-state',state||'idle'); }catch(e){}
    window.__vmiTurnState=state||'idle';
  }
  function aiSetGeneratingUI(on){
    if(aiStopBtn)aiStopBtn.hidden=!on;
    if(aiChatSendBtn)aiChatSendBtn.disabled=!!on;
  }
  function aiCancelActiveTurn(){
    if(typeof aiActiveTurnCancel==='function'){
      try{ aiActiveTurnCancel(); }catch(e){}
    }
  }
  function aiAddTurnNotice(kind,text,ctx,opts){
    if(!aiChatLog)return null;
    opts=opts||{};
    var zh=lang==='zh';
    var item=document.createElement('div');
    item.className='ai-msg-item ai-msg-item-'+(kind==='error'?'error':'notice');
    item.setAttribute('data-state',kind==='error'?'failed':(kind==='canceled'?'canceled':'notice'));
    var el=document.createElement('div');
    el.className='ai-msg ai-msg-'+(kind==='error'?'error':'notice');
    var body=document.createElement('div');
    body.className='ai-msg-body';
    body.textContent=text;
    el.appendChild(body);
    item.appendChild(el);
    if(kind==='error'||kind==='canceled'){
      var actions=document.createElement('div');
      actions.className='ai-turn-actions';
      var partial=typeof opts.partial==='string'?opts.partial:'';
      if(partial.trim()&&typeof opts.onContinue==='function'){
        var contBtn=document.createElement('button');
        contBtn.type='button';
        contBtn.className='ai-continue-btn';
        contBtn.innerHTML=AI_ICONS.continue+'<span class="ai-continue-label">'+(zh?'继续生成':'Continue')+'</span>';
        contBtn.setAttribute('aria-label',zh?'继续生成剩余内容':'Continue generating');
        contBtn.addEventListener('click',function(){
          if(aiBusy)return;
          try{ opts.onContinue(); }catch(e){}
        });
        actions.appendChild(contBtn);
      }
      var btn=document.createElement('button');
      btn.type='button';
      btn.className='ai-retry-btn';
      btn.innerHTML=AI_ICONS.retry+'<span class="ai-retry-label"></span>';
      var lbl=btn.querySelector('.ai-retry-label');
      if(lbl)lbl.textContent=(zh?'重新生成':'Regenerate');
      btn.setAttribute('aria-label',zh?'重新生成本轮回复':'Regenerate this reply');
      actions.appendChild(btn);
      if(partial.trim()){
        var copyBtn=document.createElement('button');
        copyBtn.type='button';
        copyBtn.className='ai-copy-partial-btn';
        copyBtn.innerHTML=AI_ICONS.copy+'<span class="ai-copy-partial-label">'+(zh?'复制已有内容':'Copy partial')+'</span>';
        copyBtn.setAttribute('aria-label',zh?'复制已生成内容':'Copy generated content');
        copyBtn.addEventListener('click',function(){
          aiCopyPlain(partial).then(function(ok){
            copyBtn.classList.toggle('copied',!!ok);
            aiSetStatus(ok?(zh?'已复制已生成内容':'Copied generated content'):(zh?'复制失败，请检查浏览器剪贴板权限':'Copy failed. Check clipboard permission.'));
          });
        });
        actions.appendChild(copyBtn);
      }
      item.appendChild(actions);
    }
    el._item=item;
    item._rawText=text;
    aiChatLog.appendChild(item);
    if(ctx&&ctx.nodes)ctx.nodes.push(item);
    aiScrollToEnd();
    return item;
  }
  function aiUpdateRetryLabels(){
    var zh=lang==='zh';
    document.querySelectorAll('.ai-retry-label').forEach(function(lbl){
      lbl.textContent=(zh?'重新生成':'Regenerate');
    });
    document.querySelectorAll('.ai-retry-btn').forEach(function(btn){
      btn.setAttribute('aria-label',zh?'重新生成本轮回复':'Regenerate this reply');
    });
    document.querySelectorAll('.ai-continue-label').forEach(function(lbl){
      lbl.textContent=(zh?'继续生成':'Continue');
    });
    document.querySelectorAll('.ai-continue-btn').forEach(function(btn){
      btn.setAttribute('aria-label',zh?'继续生成剩余内容':'Continue generating');
    });
    document.querySelectorAll('.ai-copy-partial-label').forEach(function(lbl){
      lbl.textContent=(zh?'复制已有内容':'Copy partial');
    });
  }

  /* ---------- Vmi message rendering · Markdown / copy / quote ---------- */
  var AI_ICONS={
    copy:'<svg class="ic-copy" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
    check:'<svg class="ic-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    caret:'<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
    scan:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8V6a2 2 0 0 1 2-2h2"/><path d="M16 4h2a2 2 0 0 1 2 2v2"/><path d="M20 16v2a2 2 0 0 1-2 2h-2"/><path d="M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/><path d="M9 9h6"/><path d="M9 15h6"/></svg>',
    alert:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    text:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16"/><path d="M4 12h12"/><path d="M4 18h8"/></svg>',
    key:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8"/><path d="m16 7 2 2"/><path d="m14 9 2 2"/></svg>',
    desc:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9h10"/><path d="M7 13h7"/></svg>',
    edit:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    retry:'<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    continue:'<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4l10 8-10 8V4z"/><path d="M19 5v14"/></svg>'
  };
  var AI_QUOTE_HEAD='引用内容：';
  var aiQuoteText='';
  var AI_DRAFT_KEY='ving-vmi-draft-v1';

  function aiEsc(str){
    return String(str==null?'':str)
      .replace(/&/g,'&amp;')
      .replace(/</g,'&lt;')
      .replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;');
  }

  function aiSafeUrl(u){
    u=String(u||'').trim();
    if(/^(https?:|mailto:)/i.test(u))return u;
    return '';
  }

  function aiMdInline(raw){
    var s=aiEsc(raw);
    var codes=[];
    s=s.replace(/`([^`\n]+)`/g,function(m,c){ codes.push(c); return '\u0001IC'+(codes.length-1)+'\u0001'; });
    s=s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g,function(m,alt,url){
      var safe=aiSafeUrl(url);
      var label=alt||url;
      return safe?'<a href="'+safe+'" target="_blank" rel="noopener noreferrer">'+label+'</a>':label;
    });
    s=s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g,function(m,label,url){
      var safe=aiSafeUrl(url);
      return safe?'<a href="'+safe+'" target="_blank" rel="noopener noreferrer">'+label+'</a>':label;
    });
    s=s.replace(/\*\*([^*\n]+)\*\*/g,'<strong>$1</strong>');
    s=s.replace(/__([^_\n]+)__/g,'<strong>$1</strong>');
    s=s.replace(/(^|[^*])\*([^*\n]+)\*/g,'$1<em>$2</em>');
    s=s.replace(/(^|[^_\w])_([^_\n]+)_/g,'$1<em>$2</em>');
    s=s.replace(/~~([^~\n]+)~~/g,'<del>$1</del>');
    s=s.replace(/\u0001IC(\d+)\u0001/g,function(m,i){ return '<code>'+codes[+i]+'</code>'; });
    return s;
  }

  function aiMdSplitRow(line){
    var s=String(line||'').trim().replace(/^\|/,'').replace(/\|$/,'');
    var cells=[],cur='';
    for(var i=0;i<s.length;i++){
      var ch=s[i];
      if(ch==='\\'&&s[i+1]==='|'){ cur+='|'; i++; continue; }
      if(ch==='|'){ cells.push(cur.trim()); cur=''; continue; }
      cur+=ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function aiMdTable(lines,start){
    var header=aiMdSplitRow(lines[start]);
    var aligns=aiMdSplitRow(lines[start+1]).map(function(c){
      var l=c.charAt(0)===':', r=c.charAt(c.length-1)===':';
      return (l&&r)?'center':(r?'right':(l?'left':''));
    });
    var rows=[],i=start+2;
    while(i<lines.length&&lines[i].indexOf('|')>=0&&!/^\s*$/.test(lines[i])){
      rows.push(aiMdSplitRow(lines[i]));
      i++;
    }
    var html='<div class="ai-table-wrap"><table border="1" cellspacing="0" cellpadding="6"><thead><tr>';
    header.forEach(function(c,j){
      var al=aligns[j]?' style="text-align:'+aligns[j]+'"':'';
      html+='<th'+al+'>'+aiMdInline(c)+'</th>';
    });
    html+='</tr></thead><tbody>';
    rows.forEach(function(r){
      html+='<tr>';
      for(var j=0;j<header.length;j++){
        var al=aligns[j]?' style="text-align:'+aligns[j]+'"':'';
        html+='<td'+al+'>'+aiMdInline(r[j]||'')+'</td>';
      }
      html+='</tr>';
    });
    html+='</tbody></table></div>';
    return {html:html,next:i};
  }

  function aiMdList(lines,start){
    var items=[],i=start;
    while(i<lines.length){
      var line=lines[i];
      if(/^\s*$/.test(line))break;
      var m=line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if(!m)break;
      items.push({indent:m[1].replace(/\t/g,'  ').length,ordered:/\d/.test(m[2]),text:m[3]});
      i++;
    }
    var pos=0;
    function build(levelIndent){
      var ordered=null,tag='',html='';
      while(pos<items.length&&items[pos].indent>=levelIndent){
        var it=items[pos];
        if(it.indent>levelIndent){
          html+=build(it.indent);
          continue;
        }
        if(ordered===null||it.ordered!==ordered){
          if(ordered!==null)html+='</'+tag+'>';
          ordered=it.ordered;
          tag=ordered?'ol':'ul';
          html+='<'+tag+'>';
        }
        var content=it.text;
        var task=null;
        var tm=content.match(/^\[([ xX])\]\s+(.*)$/);
        if(tm){ task=tm[1].toLowerCase()==='x'; content=tm[2]; }
        pos++;
        var nested='';
        if(pos<items.length&&items[pos].indent>levelIndent){
          nested=build(items[pos].indent);
        }
        if(task!==null){
          html+='<li class="task"><input type="checkbox" disabled'+(task?' checked':'')+'>'+aiMdInline(content)+nested+'</li>';
        }else{
          html+='<li>'+aiMdInline(content)+nested+'</li>';
        }
      }
      if(ordered!==null)html+='</'+tag+'>';
      return html;
    }
    var html=items.length?build(items[0].indent):'';
    return {html:html,next:i};
  }

  function aiMdCodeBlock(b){
    var zh=lang==='zh';
    var langLabel=b.lang?aiEsc(b.lang):'code';
    var title=zh?'复制代码':'Copy code';
    return '<div class="ai-code"><div class="ai-code-head"><span class="ai-code-lang">'+langLabel+'</span>'+
      '<button type="button" class="ai-code-copy" title="'+title+'" aria-label="'+title+'" data-cn-title="复制代码" data-en-title="Copy code">'+
      AI_ICONS.copy+AI_ICONS.check+'<span class="ai-copy-label">'+(zh?'已复制':'Copied')+'</span></button></div>'+
      '<pre><code>'+aiEsc(b.code)+'</code></pre></div>';
  }

  function aiRenderMarkdown(md){
    var src=String(md==null?'':md).replace(/\r\n?/g,'\n');
    if(!src)return '';
    var codeBlocks=[];
    var marker='\u0000CODEBLOCK';
    src=src.replace(/```([^\n`]*)\n([\s\S]*?)```/g,function(m,langStr,code){
      var idx=codeBlocks.length;
      codeBlocks.push({lang:(langStr||'').trim(),code:code.replace(/\n$/,'')});
      return '\n'+marker+idx+'\u0000\n';
    });
    // Unterminated fence while the reply is still streaming
    src=src.replace(/```([^\n`]*)\n([\s\S]*)$/,function(m,langStr,code){
      var idx=codeBlocks.length;
      codeBlocks.push({lang:(langStr||'').trim(),code:code.replace(/\n$/,'')});
      return '\n'+marker+idx+'\u0000\n';
    });
    var lines=src.split('\n');
    var out=[],i=0;
    var codeRe=new RegExp('^\\s*\\u0000CODEBLOCK(\\d+)\\u0000\\s*$');
    var isListRe=/^(\s*)(?:[-*+]|\d+[.)])\s+/;
    while(i<lines.length){
      var line=lines[i],m;
      if(!line.replace(/\s+/g,'')){ i++; continue; }
      if((m=line.match(codeRe))){
        var cb=codeBlocks[+m[1]];
        if(cb)out.push(aiMdCodeBlock(cb));
        i++; continue;
      }
      if((m=line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))){
        var lvl=m[1].length;
        out.push('<h'+lvl+'>'+aiMdInline(m[2])+'</h'+lvl+'>');
        i++; continue;
      }
      if(/^ {0,3}([-*_])\s*(\1\s*){2,}$/.test(line)){ out.push('<hr>'); i++; continue; }
      if(line.indexOf('|')>=0&&i+1<lines.length&&/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i+1])){
        var tb=aiMdTable(lines,i);
        out.push(tb.html);
        i=tb.next; continue;
      }
      if(/^ {0,3}>\s?/.test(line)){
        var qlines=[];
        while(i<lines.length&&/^ {0,3}>\s?/.test(lines[i])){
          qlines.push(lines[i].replace(/^ {0,3}>\s?/,''));
          i++;
        }
        out.push('<blockquote>'+aiRenderMarkdown(qlines.join('\n'))+'</blockquote>');
        continue;
      }
      if(isListRe.test(line)){
        var ls=aiMdList(lines,i);
        out.push(ls.html);
        i=ls.next; continue;
      }
      var plines=[];
      while(i<lines.length&&!/^\s*$/.test(lines[i])&&
            !/^ {0,3}(#{1,6})\s+/.test(lines[i])&&
            !/^ {0,3}>\s?/.test(lines[i])&&
            !isListRe.test(lines[i])&&
            !codeRe.test(lines[i])&&
            !/^ {0,3}([-*_])\s*(\1\s*){2,}$/.test(lines[i])){
        plines.push(aiMdInline(lines[i].replace(/ {2,}$/,'')));
        i++;
      }
      if(!plines.length){ i++; continue; }
      out.push('<p>'+plines.join('<br>')+'</p>');
    }
    return '<div class="ai-md">'+out.join('')+'</div>';
  }

  function aiPlainInline(text){
    return String(text==null?'':text).split('\n').map(function(t){
      t=t.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g,function(m,alt){ return alt||''; });
      t=t.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g,function(m,label,url){
        return label===url?label:(label+' ('+url+')');
      });
      t=t.replace(/`([^`]+)`/g,'$1');
      t=t.replace(/\*\*([^*]+)\*\*/g,'$1');
      t=t.replace(/__([^_]+)__/g,'$1');
      t=t.replace(/~~([^~]+)~~/g,'$1');
      t=t.replace(/\*([^*]+)\*/g,'$1');
      t=t.replace(/(^|[^_\w])_([^_\n]+)_/g,'$1$2');
      t=t.replace(/^\s*>\s?/,'');
      return t;
    }).join('\n');
  }

  // Plain-text copy: strip markdown syntax, keep paragraphs / line breaks / list levels.
  function aiMarkdownToPlain(md){
    var src=String(md==null?'':md).replace(/\r\n?/g,'\n');
    var lines=src.split('\n');
    var out=[];
    var inCode=false;
    for(var i=0;i<lines.length;i++){
      var line=lines[i],m;
      if(/^\s*```/.test(line)){ inCode=!inCode; continue; }
      if(inCode){ out.push(line); continue; }
      if(line.indexOf('|')>=0&&i+1<lines.length&&/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i+1])){
        out.push(aiMdSplitRow(line).map(aiPlainInline).join('\t'));
        i++;
        while(i+1<lines.length&&lines[i+1].indexOf('|')>=0&&!/^\s*$/.test(lines[i+1])){
          i++;
          out.push(aiMdSplitRow(lines[i]).map(aiPlainInline).join('\t'));
        }
        continue;
      }
      if((m=line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/))){ out.push(aiPlainInline(m[2])); continue; }
      if(/^ {0,3}([-*_])\s*(\1\s*){2,}$/.test(line)){ out.push(''); continue; }
      if((m=line.match(/^ {0,3}>\s?(.*)$/))){ out.push(aiPlainInline(m[1])); continue; }
      if((m=line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/))){
        out.push(m[1]+m[2]+' '+aiPlainInline(m[3]));
        continue;
      }
      out.push(aiPlainInline(line));
    }
    var text=out.join('\n');
    text=text.replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n');
    return text.replace(/^\n+/,'').replace(/\n+$/,'');
  }

  function aiComposeUserContent(quote,text){
    if(!quote)return text;
    var quoted=String(quote).split(/\r?\n/).map(function(l){ return '> '+l; }).join('\n');
    return AI_QUOTE_HEAD+'\n'+quoted+'\n\n'+text;
  }

  function aiParseUserContent(content){
    content=String(content==null?'':content);
    var head=AI_QUOTE_HEAD+'\n';
    if(content.indexOf(head)!==0)return {quote:'',text:content};
    var rest=content.slice(head.length);
    var sep=rest.indexOf('\n\n');
    if(sep<0)return {quote:'',text:content};
    var qBlock=rest.slice(0,sep);
    var text=rest.slice(sep+2);
    var quote=qBlock.split('\n').map(function(l){ return l.replace(/^>\s?/,''); }).join('\n');
    return {quote:quote,text:text};
  }

  function aiFillUserBubble(el,content){
    var body=el.querySelector('.ai-msg-body')||el;
    var parsed=aiParseUserContent(content);
    body.innerHTML='';
    if(parsed.quote){
      var q=document.createElement('div');
      q.className='ai-user-quote';
      q.textContent=parsed.quote;
      body.appendChild(q);
    }
    var t=document.createElement('div');
    t.className='ai-user-text';
    t.textContent=parsed.text;
    body.appendChild(t);
  }

  function aiBuildMsgActions(){
    var zh=lang==='zh';
    var wrap=document.createElement('div');
    wrap.className='ai-msg-actions';
    var copyBtn=document.createElement('button');
    copyBtn.type='button';
    copyBtn.className='ai-msg-act ai-msg-copy';
    copyBtn.setAttribute('title',zh?'复制':'Copy');
    copyBtn.setAttribute('aria-label',zh?'复制':'Copy');
    copyBtn.setAttribute('data-cn-title','复制');
    copyBtn.setAttribute('data-en-title','Copy');
    copyBtn.innerHTML=AI_ICONS.copy+AI_ICONS.check+'<span class="ai-copy-feedback">'+(zh?'已复制':'Copied')+'</span>';
    var moreBtn=document.createElement('button');
    moreBtn.type='button';
    moreBtn.className='ai-msg-act ai-msg-more';
    moreBtn.setAttribute('title',zh?'更多复制格式':'More copy formats');
    moreBtn.setAttribute('aria-label',zh?'更多复制格式':'More copy formats');
    moreBtn.setAttribute('aria-haspopup','menu');
    moreBtn.setAttribute('data-cn-title','更多复制格式');
    moreBtn.setAttribute('data-en-title','More copy formats');
    moreBtn.innerHTML=AI_ICONS.caret;
    wrap.appendChild(copyBtn);
    wrap.appendChild(moreBtn);
    return wrap;
  }

  function aiAddBubble(role,text,opts){
    opts=opts||{};
    if(!aiChatLog)return null;
    var item=document.createElement('div');
    item.className='ai-msg-item ai-msg-item-'+role;
    var el=document.createElement('div');
    el.className='ai-msg ai-msg-'+role;
    var body=document.createElement('div');
    body.className='ai-msg-body';
    el.appendChild(body);
    item.appendChild(el);
    if(role==='user'||role==='assistant'){
      item.appendChild(aiBuildMsgActions());
    }
    if(opts.streaming)item.classList.add('streaming');
    el._item=item;
    item._rawText=(text==null?'':String(text));
    aiChatLog.appendChild(item);
    if(role==='user'){
      aiFillUserBubble(el,item._rawText);
    }else if(role==='assistant'){
      body.innerHTML=aiRenderMarkdown(item._rawText);
      el._rawText=item._rawText;
    }else{
      body.textContent=item._rawText;
    }
    if(!opts.noScroll)aiScrollToEnd();
    return el;
  }

  function aiUpdateBubbleMarkdown(el,text){
    if(!el)return;
    var item=el._item;
    text=(text==null?'':String(text));
    var body=el.querySelector('.ai-msg-body');
    if(body)body.innerHTML=aiRenderMarkdown(text);
    el._rawText=text;
    if(item)item._rawText=text;
  }

  function aiFinalizeBubble(el,text){
    if(!el)return;
    var item=el._item;
    if(item)item.classList.remove('streaming');
    aiUpdateBubbleMarkdown(el,text);
  }

  function aiShowTyping(){
    if(!aiChatLog)return null;
    var item=document.createElement('div');
    item.className='ai-msg-item ai-msg-item-assistant ai-msg-item-typing';
    var el=document.createElement('div');
    el.className='ai-msg ai-msg-assistant';
    el.innerHTML='<span class="ai-msg-typing"><i></i><i></i><i></i></span>';
    el._item=item;
    item.appendChild(el);
    aiChatLog.appendChild(item);
    aiScrollToEnd();
    return el;
  }

  /* ---------- Clipboard helpers ---------- */
  function aiLegacyCopyText(text){
    var ta=document.createElement('textarea');
    ta.value=text;
    ta.setAttribute('readonly','');
    ta.style.cssText='position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);
    var ok=false;
    try{
      ta.select();
      ta.setSelectionRange(0,ta.value.length);
      ok=document.execCommand('copy');
    }catch(e){}
    document.body.removeChild(ta);
    return ok;
  }

  function aiLegacyCopyHtml(html,plain){
    var box=document.createElement('div');
    box.contentEditable='true';
    box.style.cssText='position:fixed;left:-9999px;top:0;opacity:0;white-space:normal;';
    box.innerHTML=html||'';
    document.body.appendChild(box);
    var ok=false;
    try{
      var range=document.createRange();
      range.selectNodeContents(box);
      var sel=window.getSelection();
      var saved=(sel&&sel.rangeCount)?sel.getRangeAt(0).cloneRange():null;
      if(sel){
        sel.removeAllRanges();
        sel.addRange(range);
      }
      ok=document.execCommand('copy');
      if(sel){
        sel.removeAllRanges();
        if(saved){ try{ sel.addRange(saved); }catch(e){} }
      }
    }catch(e){}
    document.body.removeChild(box);
    if(!ok&&plain)ok=aiLegacyCopyText(plain);
    return ok;
  }

  function aiCopyPlain(text){
    text=String(text==null?'':text);
    if(navigator.clipboard&&navigator.clipboard.writeText){
      return navigator.clipboard.writeText(text).then(function(){ return true; },function(){
        return aiLegacyCopyText(text);
      });
    }
    return Promise.resolve(aiLegacyCopyText(text));
  }

  function aiCopyRich(html,plain){
    if(navigator.clipboard&&window.ClipboardItem&&navigator.clipboard.write){
      try{
        var item=new ClipboardItem({
          'text/html':new Blob([html],{type:'text/html'}),
          'text/plain':new Blob([plain],{type:'text/plain'})
        });
        return navigator.clipboard.write([item]).then(function(){ return true; },function(){
          return aiLegacyCopyHtml(html,plain);
        });
      }catch(e){}
    }
    return Promise.resolve(aiLegacyCopyHtml(html,plain));
  }

  function aiMessagePlainText(item){
    if(!item)return '';
    return aiMarkdownToPlain(item._rawText||'');
  }

  function aiMessageRichHtml(item){
    var raw=item&&item._rawText?item._rawText:'';
    if(item&&item.classList.contains('ai-msg-item-user')){
      var pq=aiParseUserContent(raw);
      var h='';
      if(pq.quote)h+='<blockquote>'+aiEsc(pq.quote).replace(/\n/g,'<br>')+'</blockquote>';
      h+='<p>'+aiEsc(pq.text).replace(/\n/g,'<br>')+'</p>';
      return h;
    }
    var wrap=document.createElement('div');
    wrap.innerHTML=aiRenderMarkdown(raw);
    wrap.querySelectorAll('.ai-code-head').forEach(function(n){
      if(n.parentNode)n.parentNode.removeChild(n);
    });
    return wrap.innerHTML;
  }

  function aiShowMsgCopyState(btn,ok){
    if(!btn)return;
    var fb=btn.querySelector('.ai-copy-feedback');
    btn.classList.remove('copied','failed');
    if(ok){
      if(fb)fb.textContent=lang==='zh'?'已复制':'Copied';
      btn.classList.add('copied');
    }else{
      if(fb)fb.textContent=lang==='zh'?'复制失败':'Copy failed';
      btn.classList.add('failed');
    }
    if(btn._aiCopyTimer)clearTimeout(btn._aiCopyTimer);
    btn._aiCopyTimer=setTimeout(function(){
      btn.classList.remove('copied','failed');
      if(fb)fb.textContent=lang==='zh'?'已复制':'Copied';
      btn._aiCopyTimer=null;
    },2000);
  }

  function aiShowCodeCopyState(btn,ok){
    if(!btn)return;
    var label=btn.querySelector('.ai-copy-label');
    btn.classList.remove('copied','failed');
    if(ok){
      if(label)label.textContent=lang==='zh'?'已复制':'Copied';
      btn.classList.add('copied');
    }else{
      if(label)label.textContent=lang==='zh'?'复制失败':'Copy failed';
      btn.classList.add('failed');
    }
    if(btn._aiCopyTimer)clearTimeout(btn._aiCopyTimer);
    btn._aiCopyTimer=setTimeout(function(){
      btn.classList.remove('copied','failed');
      if(label)label.textContent=lang==='zh'?'已复制':'Copied';
      btn._aiCopyTimer=null;
    },2000);
  }

  function aiCopyMessage(item,fmt){
    if(!item)return Promise.resolve(false);
    var p;
    if(fmt==='markdown'){
      p=aiCopyPlain(item._rawText||'');
    }else if(fmt==='rich'){
      p=aiCopyRich(aiMessageRichHtml(item),aiMessagePlainText(item));
    }else{
      p=aiCopyPlain(aiMessagePlainText(item));
    }
    return p.then(function(ok){
      var btn=item.querySelector('.ai-msg-copy');
      aiShowMsgCopyState(btn,ok);
      if(!ok)aiSetStatus(lang==='zh'?'复制失败，请检查浏览器剪贴板权限或手动选择文字复制':'Copy failed. Check clipboard permission or copy manually.');
      return ok;
    });
  }

  function aiCopyCodeBlock(btn){
    var block=btn.closest('.ai-code');
    var codeEl=block?block.querySelector('pre code'):null;
    var code=codeEl?codeEl.textContent:'';
    if(!code){ aiShowCodeCopyState(btn,false); return; }
    aiCopyPlain(code).then(function(ok){
      aiShowCodeCopyState(btn,ok);
      if(!ok)aiSetStatus(lang==='zh'?'复制失败，请检查浏览器剪贴板权限':'Copy failed. Check clipboard permission.');
    });
  }

  /* ---------- Quote card ---------- */
  function aiSyncQuoteToggleText(){
    var card=document.getElementById('aiQuoteCard');
    var btn=document.getElementById('aiQuoteToggle');
    if(!btn)return;
    var expanded=card&&card.classList.contains('expanded');
    if(lang==='zh')btn.textContent=expanded?'收起':'展开';
    else btn.textContent=expanded?'Collapse':'Expand';
  }

  function aiRenderQuote(){
    var card=document.getElementById('aiQuoteCard');
    var txtEl=document.getElementById('aiQuoteText');
    if(!card||!txtEl)return;
    if(!aiQuoteText){
      card.hidden=true;
      card.classList.remove('expanded');
      txtEl.textContent='';
      aiSyncQuoteToggleText();
      return;
    }
    card.hidden=false;
    card.classList.remove('expanded');
    txtEl.textContent=aiQuoteText;
    txtEl.scrollTop=0;
    aiSyncQuoteToggleText();
  }

  function aiAddQuote(text){
    text=String(text==null?'':text).replace(/\r\n?/g,'\n').trim();
    if(!text)return;
    aiQuoteText=text;
    aiRenderQuote();
    aiSaveDraft();
  }

  function aiClearQuote(){
    aiQuoteText='';
    aiRenderQuote();
    aiSaveDraft();
  }

  /* ---------- Draft persistence ---------- */
  var aiDraftSaveTimer=null;
  function aiSaveDraftNow(){
    try{
      localStorage.setItem(AI_DRAFT_KEY,JSON.stringify({
        text:aiChatInput?aiChatInput.value:'',
        quote:aiQuoteText||''
      }));
    }catch(e){}
  }
  function aiSaveDraft(){
    if(aiDraftSaveTimer)clearTimeout(aiDraftSaveTimer);
    aiDraftSaveTimer=setTimeout(function(){ aiDraftSaveTimer=null; aiSaveDraftNow(); },220);
  }
  function aiRestoreDraft(){
    try{
      var raw=localStorage.getItem(AI_DRAFT_KEY);
      if(!raw)return;
      var d=JSON.parse(raw)||{};
      if(typeof d.text==='string'&&d.text&&aiChatInput&&!aiChatInput.value){
        aiChatInput.value=d.text;
        aiChatInput.style.height='auto';
        aiChatInput.style.height=Math.min(aiChatInput.scrollHeight,140)+'px';
      }
      if(typeof d.quote==='string'&&d.quote){
        aiQuoteText=d.quote;
        aiRenderQuote();
      }
    }catch(e){}
  }

  /* ---------- Selection quick toolbar ---------- */
  var aiSelToolbar=null;
  var aiSelText='';
  var aiSelTimer=null;

  function aiGetSelectionInfo(){
    var sel=window.getSelection();
    if(!sel||sel.rangeCount===0||sel.isCollapsed)return null;
    var txt=sel.toString();
    if(!txt||!txt.trim())return null;
    var range=sel.getRangeAt(0);
    var node=range.commonAncestorContainer;
    if(node&&node.nodeType===3)node=node.parentNode;
    if(!node||!aiChatLog||!aiChatLog.contains(node))return null;
    if(aiSelToolbar&&aiSelToolbar.contains(node))return null;
    var rect=range.getBoundingClientRect();
    if(!rect||(!rect.width&&!rect.height)){
      var rs=range.getClientRects();
      if(rs&&rs.length)rect=rs[0];
      else return null;
    }
    return {text:txt,rect:rect};
  }

  function aiHideSelToolbar(){
    if(aiSelToolbar&&!aiSelToolbar.hidden)aiSelToolbar.hidden=true;
  }

  function aiMaybeShowSelToolbar(){
    if(!aiSelToolbar)return;
    if(!aiDockOpen||!aiDock||aiDock.classList.contains('ai-dock-locked')){ aiHideSelToolbar(); return; }
    var info=aiGetSelectionInfo();
    if(!info){ aiHideSelToolbar(); return; }
    aiSelText=info.text;
    aiSelToolbar.hidden=false;
    aiSelToolbar.style.left='0px';
    aiSelToolbar.style.top='0px';
    var tw=aiSelToolbar.offsetWidth||200;
    var th=aiSelToolbar.offsetHeight||36;
    var r=info.rect;
    var vw=window.innerWidth,vh=window.innerHeight;
    var left=Math.round(Math.min(Math.max(8,r.left+r.width/2-tw/2),vw-tw-8));
    var top=Math.round(r.top-th-8);
    if(top<8)top=Math.round(r.bottom+8);
    if(top+th>vh-8)top=Math.max(8,vh-th-8);
    aiSelToolbar.style.left=left+'px';
    aiSelToolbar.style.top=top+'px';
  }

  function aiClearSelection(){
    try{
      var sel=window.getSelection();
      if(sel&&sel.removeAllRanges)sel.removeAllRanges();
    }catch(e){}
  }

  /* ---------- Shared copy-format menu ---------- */
  var aiCopyMenu=null;
  var aiCopyMenuTarget=null;

  function aiCloseCopyMenu(){
    if(aiCopyMenu)aiCopyMenu.hidden=true;
    aiCopyMenuTarget=null;
  }

  function aiOpenCopyMenu(btn){
    if(!aiCopyMenu||!btn)return;
    var item=btn.closest('.ai-msg-item');
    if(!item)return;
    aiCopyMenuTarget=item;
    aiCopyMenu.hidden=false;
    var r=btn.getBoundingClientRect();
    var mw=aiCopyMenu.offsetWidth||180;
    var mh=aiCopyMenu.offsetHeight||120;
    var vw=window.innerWidth,vh=window.innerHeight;
    var left=r.left;
    if(left+mw>vw-8)left=vw-mw-8;
    if(left<8)left=8;
    var top=r.bottom+6;
    if(top+mh>vh-8)top=r.top-mh-6;
    if(top<8)top=8;
    aiCopyMenu.style.left=Math.round(left)+'px';
    aiCopyMenu.style.top=Math.round(top)+'px';
  }

  // Parse OpenAI/DeepSeek-compatible SSE streams. Calls onDelta(text) for every
  // token chunk. Resolves with { text, toolCalls, finishReason, sawDone,
  // dataEvents, parseErrors } so callers can distinguish a normal stop from
  // length truncation, content filtering, or an interrupted stream.
  function aiConsumeStream(res,onDelta,opts){
    opts=opts||{};
    return new Promise(function(resolve,reject){
      if(!res.body||!res.body.getReader){
        return res.text().then(function(t){
          if(!t||!String(t).trim())return resolve({text:'',toolCalls:[],finishReason:'',sawDone:false,dataEvents:0,parseErrors:0});
          var e=aiMkError('parse',{apiStatus:200,errorCode:'no_stream_body',detail:'response body is not readable',retryable:false});
          reject(e);
        },reject);
      }
      var reader=res.body.getReader();
      var decoder=new TextDecoder('utf-8');
      var buffer='';
      var full='';
      var toolCalls=[];
      var finished=false;
      var sawDone=false;
      var finishReason='';
      var parseErrors=0;
      var dataEvents=0;
      function callActivity(){
        if(typeof opts.onActivity==='function'){
          try{ opts.onActivity(); }catch(e){}
        }
      }
      function finish(err){
        if(finished)return;
        finished=true;
        // Release the response body explicitly: stopping at [DONE] without
        // cancelling leaves the connection open and shows up as ERR_ABORTED.
        try{ if(reader.cancel)reader.cancel().catch(function(){}); }catch(e){}
        if(err)reject(err);
        else resolve({
          text:full,
          toolCalls:toolCalls.filter(function(c){return !!c;}),
          finishReason:finishReason,
          sawDone:sawDone,
          dataEvents:dataEvents,
          parseErrors:parseErrors
        });
      }
      function processBlock(block){
        var lines=block.split('\n');
        for(var j=0;j<lines.length;j++){
          var line=lines[j].trim();
          if(!line)continue;
          if(line.charAt(0)===':'){ callActivity(); continue; }
          if(line.indexOf('data:')!==0)continue;
          var data=line.slice(5).trim();
          if(!data)continue;
          if(data==='[DONE]'){ sawDone=true; finish(); return 'stop'; }
          try{
            var obj=JSON.parse(data);
            dataEvents++;
            callActivity();
            if(obj&&obj.error){
              var em=typeof obj.error==='string'?obj.error:(obj.error.message||'');
              em=aiSanitizeLogText(em,160);
              var ek='busy';
              if(/分组|无可用渠道|没有该模型|模型.{0,8}(不存在|不可用|无权限)|model.{0,20}(not found|not exist|no available|unavailable|not allowed|not supported)/i.test(em))ek='model';
              else if(/invalid.{0,12}key|unauthorized|incorrect api key|authentication/i.test(em))ek='config';
              else if(/rate|quota|limit|too many|繁忙|throttl/i.test(em))ek='busy';
              var ee=aiMkError(ek,{
                apiStatus:200,upstreamStatus:200,detail:em,errorCode:'sse_error',
                retryable:ek==='busy'
              });
              finish(ee);
              return 'stop';
            }
            var choice=obj&&obj.choices&&obj.choices[0];
            if(choice&&choice.finish_reason)finishReason=String(choice.finish_reason);
            var d=choice&&choice.delta;
            if(d){
              if(typeof d.content==='string'&&d.content){
                full+=d.content;
                onDelta(d.content);
              }
              // Tool calls stream as fragments: the first chunk carries
              // id/name, later chunks only append argument text.
              if(Array.isArray(d.tool_calls)){
                for(var k=0;k<d.tool_calls.length;k++){
                  var part=d.tool_calls[k];
                  if(!part)continue;
                  var idx=(typeof part.index==='number')?part.index:k;
                  if(!toolCalls[idx])toolCalls[idx]={id:'',type:'function',function:{name:'',arguments:''}};
                  if(part.id)toolCalls[idx].id=part.id;
                  if(part.function){
                    if(part.function.name)toolCalls[idx].function.name+=part.function.name;
                    if(part.function.arguments)toolCalls[idx].function.arguments+=part.function.arguments;
                  }
                }
              }
            }
          }catch(e){
            // Count real malformed JSON payload lines; comments/blank lines are skipped above.
            parseErrors++;
          }
        }
        return 'ok';
      }
      function pump(){
        reader.read().then(function(r){
          if(finished)return;
          if(r.done){
            // Flush any remaining bytes held by the streaming UTF-8 decoder.
            try{ buffer+=decoder.decode(); }catch(e){}
            if(buffer&&buffer.trim()){
              var tail=buffer;
              buffer='';
              processBlock(tail);
              if(finished)return;
            }
            var cleanFinish=finishReason==='stop'||finishReason==='tool_calls'||finishReason==='length'||finishReason==='function_call'||finishReason==='content_filter';
            if(parseErrors>0&&!full&&!toolCalls.length){
              finish(aiMkError('parse',{apiStatus:200,errorCode:'sse_parse',detail:'malformed SSE payload',retryable:false}));
              return;
            }
            if(!sawDone&&!cleanFinish){
              finish(aiMkError('interrupted',{
                apiStatus:200,upstreamStatus:200,errorCode:'stream_incomplete',
                detail:'stream ended before completion',retryable:true
              }));
              return;
            }
            finish();
            return;
          }
          buffer=(buffer+decoder.decode(r.value,{stream:true})).replace(/\r\n/g,'\n');
          var blocks=buffer.split('\n\n');
          buffer=blocks.pop();
          for(var i=0;i<blocks.length;i++){
            processBlock(blocks[i]);
            if(finished)return;
          }
          pump();
        }).catch(function(err){
          finish(err);
        });
      }
      pump();
    });
  }

  function aiResetComposer(){
    aiBusy=false;
    aiActiveRequest=null;
    aiActiveTurnCancel=null;
    if(aiStopBtn)aiStopBtn.hidden=true;
    if(aiChatSendBtn)aiChatSendBtn.disabled=false;
    aiSetStatus('');
    aiPersistChat();
  }

  /* ---------- AI interface control (strict whitelist) ---------- */
  // The model can only request these five actions. Anything outside the list
  // is rejected here, so a bad/forged tool call cannot touch the site.
  var AI_VIEWS=['home','about','works','links','workspace','cg','contact'];
  var AI_VIEW_LABELS={home:'首页',about:'关于',works:'作品',links:'联动',workspace:'工作台',cg:'CG素材',contact:'联系'};
  var AI_TABS=['plan','unified','storyboard','console','agent','card','settings'];
  var AI_TAB_LABELS={plan:'计划表',unified:'日报',storyboard:'影视创作',console:'指令',agent:'快捷工具',card:'名片',settings:'设置'};
  var AI_MAX_TOOL_ROUNDS=2;
  // 日报（月份管理 + 主播数据）AI 修改快照，供 undo_report_change / undo_streamer_change 撤销
  var AI_REPORT_HISTORY=[];
  var AI_MAX_REPORT_HISTORY=12; // 至少保留最近 10 次操作快照
  var AI_REPORT_TOOLS=['update_streamer','create_report_month','switch_report_month','get_report_months','copy_report_month','undo_report_change','undo_streamer_change'];
  // 影视创作（心智图）AI 修改快照，供 undo_mindmap_change 撤销
  var AI_MINDMAP_HISTORY=[];
  var AI_MAX_MINDMAP_HISTORY=10;
  // The user message of the current turn, kept for tool-call gating.
  var AI_USER_TURN_TEXT='';
  // clear_cache only runs when the user's own message contains one of these
  // words — the model cannot clear the cache by deciding to on its own.
  var AI_CLEAR_CACHE_WORDS=['清理缓存','清除缓存','清缓存','清空缓存','刷新缓存','刷新页面','刷新一下','加载最新版本','更新版本'];

  function aiAddActionLine(text){
    var el=document.createElement('div');
    el.className='ai-action';
    el.textContent='↳ '+text;
    aiChatLog.appendChild(el);
    aiScrollToEnd();
    return el;
  }

  function aiUpdateUndoButton(){
    if(!aiUndoBtn)return;
    var count=AI_REPORT_HISTORY.length;
    aiUndoBtn.disabled=count===0;
    aiUndoBtn.setAttribute('data-count',String(count));
    aiUndoBtn.textContent=(lang==='en'?'Undo':'撤销')+(count?' ('+count+')':'');
  }
  function aiReportSnapshot(){
    var data=window.__vingData||{};
    AI_REPORT_HISTORY.push({
      streamers: reportDeepCopy(streamerData||{}),
      reportHistory: reportDeepCopy(data.reportHistory||{}),
      reportMonthsInit: data.reportMonthsInit===true,
      selected: currentViewMonth||''
    });
    if(AI_REPORT_HISTORY.length>AI_MAX_REPORT_HISTORY)AI_REPORT_HISTORY.shift();
    aiUpdateUndoButton();
  }
  function aiReportApplySnapshot(snap){
    var data=window.__vingData||(window.__vingData={});
    data.reportHistory=reportDeepCopy(snap.reportHistory||{});
    data.streamers=reportDeepCopy(snap.streamers||{});
    data.reportMonthsInit = snap.reportMonthsInit===true;
    currentViewMonth=snap.selected||'';
    data.lastUpdated=new Date().toISOString();
    if(unifiedPanel && typeof reportRenderSelectedMonth==='function'){
      reportRenderSelectedMonth();
    }else{
      streamerData=data.streamers||{};
    }
    if(typeof ghSave==='function')ghSave(data);
    aiUpdateUndoButton();
    return true;
  }
  // 把当前 streamerData 写入当前选中月份（reportHistory）并镜像到顶层 streamers
  function aiCommitSelectedMonth(syncCloud){
    var data=window.__vingData;
    if(!data)return;
    var hist=typeof reportHistory==='function'?reportHistory():null;
    var entry=hist?hist[currentViewMonth]:null;
    if(entry && typeof entry==='object'){
      entry.streamers=streamerData||{};
      entry.updatedAt=new Date().toISOString();
    }
    data.streamers=streamerData||{};
    data.lastUpdated=new Date().toISOString();
    if(syncCloud!==false && typeof ghSave==='function')ghSave(data);
  }
  function aiApplyStreamers(newData){
    streamerData=newData||{};
    aiCommitSelectedMonth(true);
    refreshAllVisuals(streamerData);
    try{ localStorage.setItem('ving-unified-report-data',JSON.stringify(streamerData)); }catch(e){}
    aiUpdateUndoButton();
  }

  function aiRunTool(name,rawArgs,userText){
    var args={};
    try{ args=JSON.parse(rawArgs||'{}')||{}; }catch(e){ return {ok:false,error:'invalid_arguments'}; }
    // 权限校验：日报类工具必须处于已解锁工作台（携带工作台密码）的会话中
    if(AI_REPORT_TOOLS.indexOf(name)>=0 && !_getWsPassword())return {ok:false,error:'auth_required'};
    try{
      if(name==='navigate'){
        var v=String(args.view||'');
        if(AI_VIEWS.indexOf(v)<0)return {ok:false,error:'unknown_view'};
        switchView(v);
        return {ok:true,view:v,label:AI_VIEW_LABELS[v]};
      }
      if(name==='workspace_tab'){
        var t=String(args.tab||'');
        if(AI_TABS.indexOf(t)<0)return {ok:false,error:'unknown_tab'};
        switchView('workspace');
        switchWsTab(t);
        return {ok:true,tab:t,label:AI_TAB_LABELS[t]};
      }
      if(name==='set_theme'){
        var th=String(args.theme||'');
        if(th!=='dark'&&th!=='light')return {ok:false,error:'unknown_theme'};
        applyTheme(th);
        return {ok:true,theme:th};
      }
      if(name==='set_language'){
        var lg=String(args.lang||'');
        if(lg!=='zh'&&lg!=='en')return {ok:false,error:'unknown_lang'};
        setLang(lg);
        return {ok:true,lang:lg};
      }
      if(name==='scroll_to'){
        var tg=String(args.target||'');
        if(tg==='top')window.scrollTo({top:0,behavior:'smooth'});
        else if(tg==='bottom')window.scrollTo({top:document.documentElement.scrollHeight,behavior:'smooth'});
        else return {ok:false,error:'unknown_target'};
        return {ok:true,target:tg};
      }
      if(name==='update_streamer'){
        var action=String(args.action||'');
        var nm=String(args.name||'').trim();
        if(!nm)return {ok:false,error:'missing_name'};
        // 目标月份：默认当前选中月份，可用 month 指定（YYYY-MM / prev / next / current）
        var targetKey=String(args.month||'').trim();
        if(targetKey){
          if(targetKey==='prev')targetKey=reportShiftKey(currentViewMonth,-1);
          else if(targetKey==='next')targetKey=reportShiftKey(currentViewMonth,1);
          else if(targetKey==='current')targetKey=currentViewMonth;
          else {
            var mArg=targetKey.match(/^(\d{4})[-/.](\d{1,2})$/);
            if(!mArg)return {ok:false,error:'invalid_month'};
            targetKey=mArg[1]+'-'+reportPad2(parseInt(mArg[2],10));
          }
        }else{
          targetKey=currentViewMonth;
        }
        var tEntry=reportEntryOf(targetKey);
        if(!tEntry)return {ok:false,error:'month_not_found',month:targetKey,available:reportMonths()};
        if(tEntry.editable!==true)return {ok:false,error:'month_readonly',month:targetKey};
        var tData=tEntry.streamers;
        var foundKey='';
        Object.keys(tData).forEach(function(k){
          if(!foundKey && tData[k] && tData[k].name===nm)foundKey=k;
        });
        if(action==='set_count'){
          var field=String(args.field||'');
          if(field!=='shoot'&&field!=='edit')return {ok:false,error:'invalid_field'};
          if(typeof args.value!=='number'||args.value<0)return {ok:false,error:'invalid_value'};
          if(!foundKey)return {ok:false,error:'streamer_not_found'};
          aiReportSnapshot();
          tData[foundKey][field]=Math.floor(args.value);
          aiReportAfterMonthChange(targetKey);
          return {ok:true,action:'set_count',month:targetKey,name:nm,field:field,value:tData[foundKey][field],remaining:AI_REPORT_HISTORY.length};
        }
        if(action==='rename'){
          var newName=String(args.newName||'').trim();
          if(!newName)return {ok:false,error:'missing_new_name'};
          if(!foundKey)return {ok:false,error:'streamer_not_found'};
          aiReportSnapshot();
          tData[foundKey].name=newName;
          aiReportAfterMonthChange(targetKey);
          return {ok:true,action:'rename',month:targetKey,oldName:nm,newName:newName,remaining:AI_REPORT_HISTORY.length};
        }
        if(action==='add'){
          if(foundKey)return {ok:false,error:'streamer_exists'};
          aiReportSnapshot();
          var maxIdx=-1;
          Object.keys(tData).forEach(function(k){
            var mm=k.match(/^streamer_(\d+)$/);
            if(mm)maxIdx=Math.max(maxIdx,parseInt(mm[1],10));
          });
          var nk='streamer_'+(maxIdx+1);
          tData[nk]={name:nm,shoot:0,edit:0};
          aiReportAfterMonthChange(targetKey);
          return {ok:true,action:'add',month:targetKey,name:nm,key:nk,remaining:AI_REPORT_HISTORY.length};
        }
        if(action==='remove'){
          if(!foundKey)return {ok:false,error:'streamer_not_found'};
          aiReportSnapshot();
          delete tData[foundKey];
          aiReportAfterMonthChange(targetKey);
          return {ok:true,action:'remove',month:targetKey,name:nm,remaining:AI_REPORT_HISTORY.length};
        }
        return {ok:false,error:'invalid_action'};
      }
      if(name==='create_report_month'){
        var cy=parseInt(args.year,10), cm=parseInt(args.month,10);
        if(!(cy>=2000&&cy<=2100)||!(cm>=1&&cm<=12))return {ok:false,error:'invalid_year_month'};
        var cKey=reportKeyOf(cy,cm);
        var cHist=reportHistory();
        if(cHist[cKey]&&cHist[cKey].streamers)return {ok:false,error:'month_exists',month:cKey,label:reportLabel(cKey)};
        var inherit=reportInheritSource(cKey);
        var baseStreamers=inherit?inherit.streamers:(streamerData||{});
        var createdList=reportZeroedStreamers(baseStreamers);
        aiReportSnapshot();
        var nowIso=new Date().toISOString();
        cHist[cKey]={streamers:createdList,editable:true,createdAt:nowIso,updatedAt:nowIso};
        if(window.__vingData){
          window.__vingData.reportHistory=cHist;
          window.__vingData.reportMonthsInit=true;
          window.__vingData.lastUpdated=nowIso;
        }
        currentViewMonth=cKey;
        reportRenderSelectedMonth();
        if(typeof ghSave==='function')ghSave(window.__vingData);
        aiUpdateUndoButton();
        return {ok:true,action:'create',month:cKey,year:cy,monthNumber:cm,label:reportLabel(cKey),inheritedFrom:inherit?inherit.key:null,countsZeroed:true,streamers:reportStreamerSummary(createdList),remaining:AI_REPORT_HISTORY.length};
      }
      if(name==='switch_report_month'){
        var sy=parseInt(args.year,10), sm=parseInt(args.month,10);
        if(!(sy>=2000&&sy<=2100)||!(sm>=1&&sm<=12))return {ok:false,error:'invalid_year_month'};
        var sKey=reportKeyOf(sy,sm);
        var sEntry=reportEntryOf(sKey);
        if(!sEntry)return {ok:false,error:'month_not_found',month:sKey,available:reportMonths()};
        if(currentViewMonth!==sKey){
          aiReportSnapshot();
          currentViewMonth=sKey;
          reportRenderSelectedMonth();
          if(window.__vingData){
            window.__vingData.lastUpdated=new Date().toISOString();
            if(typeof ghSave==='function')ghSave(window.__vingData);
          }
          aiUpdateUndoButton();
        }
        return {ok:true,action:'switch',month:sKey,year:sy,monthNumber:sm,label:reportLabel(sKey),editable:sEntry.editable===true,streamers:reportStreamerSummary(sEntry.streamers),remaining:AI_REPORT_HISTORY.length};
      }
      if(name==='get_report_months'){
        var gMonths=reportMonths();
        var gHist=reportHistory();
        var gList=gMonths.map(function(k){
          var e=gHist[k];
          var s=(e&&e.streamers)||{};
          return {
            key:k,label:reportLabel(k),year:parseInt(k.slice(0,4),10),month:parseInt(k.slice(5,7),10),
            editable:e.editable===true,
            selected:k===currentViewMonth,
            streamerCount:Object.keys(s).length,
            streamers:reportStreamerNames(s)
          };
        });
        var gSel=reportParseKey(currentViewMonth);
        return {
          ok:true,
          today:reportTodayStr(),
          selected:{
            key:currentViewMonth||'',
            label:reportLabel(currentViewMonth),
            year:gSel?gSel.year:null,
            month:gSel?gSel.month:null,
            editable:reportSelectedEditable()
          },
          months:gList
        };
      }
      if(name==='copy_report_month'){
        var srcRaw=String(args.source||'').trim();
        var srcKey='';
        if(srcRaw==='prev')srcKey=reportShiftKey(currentViewMonth,-1);
        else if(srcRaw==='next')srcKey=reportShiftKey(currentViewMonth,1);
        else if(srcRaw==='current')srcKey=currentViewMonth;
        else {
          var mSrc=srcRaw.match(/^(\d{4})[-/.](\d{1,2})$/);
          if(!mSrc)return {ok:false,error:'invalid_source'};
          srcKey=mSrc[1]+'-'+reportPad2(parseInt(mSrc[2],10));
        }
        var srcEntry=reportEntryOf(srcKey);
        if(!srcEntry)return {ok:false,error:'source_month_not_found',source:srcKey,available:reportMonths()};
        var tgtRaw=String(args.target||'').trim();
        var tgtKey='';
        if(!tgtRaw)tgtKey=currentViewMonth;
        else if(tgtRaw==='prev')tgtKey=reportShiftKey(currentViewMonth,-1);
        else if(tgtRaw==='next')tgtKey=reportShiftKey(currentViewMonth,1);
        else if(tgtRaw==='current')tgtKey=currentViewMonth;
        else {
          var mTgt=tgtRaw.match(/^(\d{4})[-/.](\d{1,2})$/);
          if(!mTgt)return {ok:false,error:'invalid_target'};
          tgtKey=mTgt[1]+'-'+reportPad2(parseInt(mTgt[2],10));
        }
        if(!reportValidKey(tgtKey))return {ok:false,error:'invalid_target'};
        if(tgtKey===srcKey)return {ok:false,error:'same_month'};
        var cpHist=reportHistory();
        var existingTarget=(cpHist[tgtKey]&&cpHist[tgtKey].streamers)?cpHist[tgtKey]:null;
        if(existingTarget && existingTarget.editable!==true)return {ok:false,error:'month_readonly',month:tgtKey};
        var keepCounts=args.inheritCounts===true;
        var copiedList=reportCopyStreamers(srcEntry.streamers,keepCounts);
        aiReportSnapshot();
        var cpNow=new Date().toISOString();
        if(existingTarget){
          existingTarget.streamers=copiedList;
          existingTarget.updatedAt=cpNow;
        }else{
          cpHist[tgtKey]={streamers:copiedList,editable:true,createdAt:cpNow,updatedAt:cpNow};
        }
        if(window.__vingData){
          window.__vingData.reportHistory=cpHist;
          window.__vingData.reportMonthsInit=true;
        }
        if(currentViewMonth===tgtKey){
          reportRenderSelectedMonth();
        }else if(typeof initMonthSelector==='function'){
          initMonthSelector();
        }
        if(window.__vingData){
          window.__vingData.lastUpdated=cpNow;
          if(typeof ghSave==='function')ghSave(window.__vingData);
        }
        aiUpdateUndoButton();
        return {ok:true,action:'copy',source:srcKey,target:tgtKey,label:reportLabel(tgtKey),created:!existingTarget,keepCounts:keepCounts,streamers:reportStreamerSummary(copiedList),remaining:AI_REPORT_HISTORY.length};
      }
      if(name==='undo_report_change'||name==='undo_streamer_change'){
        if(!AI_REPORT_HISTORY.length)return {ok:false,error:'no_history'};
        var rSnap=AI_REPORT_HISTORY.pop();
        aiReportApplySnapshot(rSnap);
        return {ok:true,remaining:AI_REPORT_HISTORY.length,month:currentViewMonth,label:reportLabel(currentViewMonth)};
      }
      if(name==='read_mindmap'){
        if(!window.__mmAI||typeof window.__mmAI.read!=='function')return {ok:false,error:'mindmap_unavailable'};
        return window.__mmAI.read({phase:args.phase,node:args.node,item:args.item});
      }
      if(name==='update_mindmap'){
        if(!window.__mmAI||typeof window.__mmAI.update!=='function')return {ok:false,error:'mindmap_unavailable'};
        var mmBefore=window.__mmAI.getState();
        var mmRes=window.__mmAI.update(args);
        if(mmRes&&mmRes.ok&&mmBefore){
          AI_MINDMAP_HISTORY.push(mmBefore);
          if(AI_MINDMAP_HISTORY.length>AI_MAX_MINDMAP_HISTORY)AI_MINDMAP_HISTORY.shift();
        }
        return mmRes;
      }
      if(name==='undo_mindmap_change'){
        if(!window.__mmAI||typeof window.__mmAI.restore!=='function')return {ok:false,error:'mindmap_unavailable'};
        if(!AI_MINDMAP_HISTORY.length)return {ok:false,error:'no_history'};
        var mmPrev=AI_MINDMAP_HISTORY.pop();
        var mmUndo=window.__mmAI.restore(mmPrev);
        return (mmUndo&&mmUndo.ok)?{ok:true,remaining:AI_MINDMAP_HISTORY.length}:mmUndo||{ok:false,error:'restore_failed'};
      }
      if(name==='clear_cache'){
        // Hard gate: the model occasionally fires this tool spuriously (e.g.
        // on "update the data"), wiping SW/Cache Storage and reloading in the
        // middle of a task. It only runs when the user's own message this
        // turn literally asks for a cache clear / page refresh; otherwise the
        // call is rejected and the model just answers normally.
        var saidClear=false;
        var ut=String(userText||'');
        for(var gi=0;gi<AI_CLEAR_CACHE_WORDS.length;gi++){
          if(ut.indexOf(AI_CLEAR_CACHE_WORDS[gi])>=0){ saidClear=true; break; }
        }
        if(!saidClear){
          return {ok:false,error:'not_requested',
            hint:'用户没有明确要求清理缓存，本次调用已被拒绝。直接正常回答用户即可，不要再次调用本工具。'};
        }
        // Unregister every service worker and wipe all Cache Storage, then
        // reload with a timestamp so the next document fetch bypasses HTTP cache.
        var jobs=[];
        if('serviceWorker' in navigator){
          jobs.push(navigator.serviceWorker.getRegistrations().then(function(regs){
            return Promise.all(regs.map(function(r){return r.unregister();}));
          }));
        }
        if('caches' in window){
          jobs.push(caches.keys().then(function(keys){
            return Promise.all(keys.map(function(k){return caches.delete(k);}));
          }));
        }
        Promise.all(jobs).then(function(){
          var sep=location.search?'&':'?';
          location.replace(location.pathname+location.search+sep+'_r='+Date.now()+location.hash);
        });
        return {ok:true,reloading:true};
      }
    }catch(e){ return {ok:false,error:'execution_failed'}; }
    return {ok:false,error:'unknown_tool'};
  }

  function aiPageState(){
    var tabBtn=document.querySelector('.seg-btn.active');
    var mmState=null;
    try{
      var mm=null;
      if(window.__mmAI&&typeof window.__mmAI.getState==='function')mm=window.__mmAI.getState();
      else if(window.__vingData&&window.__vingData.mindmap)mm=window.__vingData.mindmap;
      if(mm&&Array.isArray(mm.phases)&&mm.phases.length){
        var cur=mm.phases.filter(function(p){return p&&p.id===mm.currentPhaseId;})[0]||mm.phases[0];
        mmState={
          currentPhase:cur?(cur.name||cur.centerTitle||''):'',
          phases:mm.phases.map(function(p){
            return {name:(p&&p.name)||'',centerTitle:(p&&p.centerTitle)||'',nodes:((p&&p.nodes)||[]).map(function(n){return (n&&n.title)||'';})};
          })
        };
      }
    }catch(e){}
    var repState=null;
    try{
      var rp=reportParseKey(currentViewMonth);
      repState={
        key:currentViewMonth||'',
        label:reportLabel(currentViewMonth),
        year:rp?rp.year:null,
        month:rp?rp.month:null,
        editable:reportSelectedEditable(),
        today:reportTodayStr(),
        months:reportMonths()
      };
    }catch(e){}
    return {
      view:(typeof currentView==='string'?currentView:''),
      tab:tabBtn?tabBtn.getAttribute('data-ws-tab'):'',
      theme:html.getAttribute('data-theme')||'dark',
      lang:lang,
      report:repState,
      streamers:streamerData||{},
      mindmap:mmState
    };
  }

  // 调试/验证桥：暴露日报月份状态与工具执行（页面同源可用）
  window.__reportAI = {
    run: function(name, args){ return aiRunTool(name, typeof args === 'string' ? args : JSON.stringify(args || {}), ''); },
    state: function(){ return { selected: currentViewMonth, months: reportMonths(), history: reportDeepCopy(reportHistory()), streamers: reportDeepCopy(streamerData) }; },
    pageState: function(){ return aiPageState(); }
  };

  function aiToolNote(name,result){
    if(name==='navigate')return '已切换到「'+(result.label||result.view)+'」';
    if(name==='workspace_tab')return '已打开工作台 · '+(result.label||result.tab);
    if(name==='set_theme')return result.theme==='light'?'已切换为浅色主题':'已切换为深色主题';
    if(name==='set_language')return result.lang==='en'?'已切换为英文':'已切换为中文';
    if(name==='scroll_to')return result.target==='top'?'已滚动到顶部':'已滚动到底部';
    if(name==='update_streamer'){
      if(result.action==='set_count')return '已更新 '+result.name+' 的'+(result.field==='shoot'?'拍摄':'剪辑')+'为 '+result.value;
      if(result.action==='rename')return '已将 '+result.oldName+' 重命名为 '+result.newName;
      if(result.action==='add')return '已新增主播 '+result.name;
      if(result.action==='remove')return '已删除主播 '+result.name;
      return '已更新主播日报';
    }
    if(name==='create_report_month')return '已新建 '+result.label+' 日报（主播名单继承自 '+(result.inheritedFrom?reportLabel(result.inheritedFrom):'空名单')+'，拍摄/剪辑数量归零）';
    if(name==='switch_report_month')return '已切换到 '+result.label+' 日报';
    if(name==='get_report_months')return '当前日报月份：'+(result.selected&&result.selected.label?result.selected.label:'未选择')+'，已创建 '+((result.months&&result.months.length)||0)+' 个月份';
    if(name==='copy_report_month')return '已复制 '+reportLabel(result.source)+' 的主播名单到 '+result.label+(result.keepCounts?'（保留数量）':'（数量归零）');
    if(name==='undo_report_change'||name==='undo_streamer_change')return '已撤销，还可撤销 '+(result.remaining!=null?result.remaining:0)+' 次';
    if(name==='read_mindmap')return '已读取影视创作内容';
    if(name==='update_mindmap')return result.summary||('已更新影视创作'+(result.action?'（'+result.action+'）':''));
    if(name==='undo_mindmap_change')return '已撤销影视创作修改，还可撤销 '+(result.remaining!=null?result.remaining:0)+' 次';
    if(name==='clear_cache')return '正在清理缓存并刷新页面…';
    return '已执行 '+name;
  }

  function aiSend(){
    if(!aiChatInput||aiBusy)return;
    aiUnlockAudio();
    var text=aiChatInput.value.trim();
    var pendingImage=aiImageState;
    if(!text&&!pendingImage)return;
    if(pendingImage){ aiSendImage(pendingImage,text); return; }
    AI_USER_TURN_TEXT=text;

    var pwd=_getWsPassword();
    if(!pwd){
      aiOpenDock();
      aiRefreshLockState();
      aiSetStatus(aiErrorText('auth'));
      return;
    }

    if(aiChatEmpty)aiChatEmpty.style.display='none';
    var quote=aiQuoteText||'';
    var userContent=aiComposeUserContent(quote,text);
    aiMessages.push({role:'user',content:userContent});
    aiAddBubble('user',userContent);
    aiPersistChat();
    aiChatInput.value='';
    aiChatInput.style.height='auto';
    if(quote)aiClearQuote();
    aiSaveDraftNow();

    var ctx={baseMessages:aiMessages.slice(),nodes:[]};
    aiStartChatGeneration(ctx);
  }

  /* ---------- Context budget helpers (client-side, mirrors backend limits) ---------- */
  function aiTruncateWithMarker(text,maxLen,marker){
    var s=String(text==null?'':text);
    if(s.length<=maxLen)return s;
    marker=marker||'\n…（内容过长，已截断）';
    var keep=Math.max(0,maxLen-marker.length);
    return s.slice(0,keep)+marker.slice(0,Math.max(0,maxLen-keep));
  }

  function aiSerializeToolResult(result){
    var txt;
    try{ txt=JSON.stringify(result==null?{}:result); }catch(e){ txt='{"ok":false,"error":"serialize_failed"}'; }
    if(typeof txt!=='string')txt=String(txt);
    if(txt.length<=AI_TOOL_RESULT_MAX_CHARS)return txt;
    var marker='\n…（工具结果过长，已截断，原长度 '+txt.length+' 字符）';
    return aiTruncateWithMarker(txt,AI_TOOL_RESULT_MAX_CHARS,marker);
  }

  function aiSumMsgChars(list){
    var n=0;
    for(var i=0;i<list.length;i++)n+=String(list[i].content||'').length;
    return n;
  }

  // Prepare the exact messages sent to /api/v-ing-ai so long conversations and
  // oversized tool results never hit backend validation (400) errors.
  // Keeps whole user turns, preserves tool-call chains, never mutates aiMessages.
  function aiPrepareRequestMessages(source,opts){
    opts=opts||{};
    var maxMsgs=opts.maxMessages||AI_REQUEST_MAX_MESSAGES;
    var maxTotal=opts.maxTotalChars||AI_REQUEST_MAX_TOTAL_CHARS;
    var maxMsg=opts.maxMessageChars||AI_REQUEST_MAX_MESSAGE_CHARS;
    var src=Array.isArray(source)?source:[];
    var normalized=[];
    var truncatedCount=0;
    for(var i=0;i<src.length;i++){
      var m=src[i];
      if(!m||typeof m!=='object')continue;
      if(m.role==='tool'){
        if(typeof m.tool_call_id!=='string'||!m.tool_call_id)continue;
        var tc=String(m.content==null?'':m.content);
        var capped=aiTruncateWithMarker(tc,Math.min(AI_TOOL_RESULT_MAX_CHARS,maxMsg),'\n…（工具结果过长，已截断）');
        if(capped!==tc)truncatedCount++;
        normalized.push({role:'tool',tool_call_id:m.tool_call_id,content:capped||'(empty)'});
        continue;
      }
      if(m.role==='assistant'&&Array.isArray(m.tool_calls)&&m.tool_calls.length){
        var calls=[];
        for(var k=0;k<m.tool_calls.length;k++){
          var tcm=m.tool_calls[k];
          if(!tcm||!tcm.function)continue;
          var args=typeof tcm.function.arguments==='string'?tcm.function.arguments:'{}';
          if(args.length>12000)args=args.slice(0,12000);
          calls.push({id:String(tcm.id||('call_'+k)),type:'function',function:{name:String(tcm.function.name||''),arguments:args}});
        }
        if(!calls.length)continue;
        var ac=String(m.content==null?'':m.content);
        var acCapped=aiTruncateWithMarker(ac,maxMsg,'\n…（内容过长，已截断）');
        if(acCapped!==ac)truncatedCount++;
        normalized.push({role:'assistant',content:acCapped,tool_calls:calls});
        continue;
      }
      if(m.role==='user'||m.role==='assistant'||m.role==='system'){
        var content=String(m.content==null?'':m.content);
        if(!content)continue;
        var cappedText=aiTruncateWithMarker(content,maxMsg,'\n…（内容过长，已截断）');
        if(cappedText!==content)truncatedCount++;
        normalized.push({role:m.role,content:cappedText});
      }
    }

    // Group into user turns; keep the newest turn and as many previous complete
    // turns as fit inside count + character budgets.
    var segments=[];
    var cur=null;
    for(var n=0;n<normalized.length;n++){
      var nm=normalized[n];
      if(nm.role==='user'){
        cur=[nm];
        segments.push(cur);
      }else{
        if(!cur){ cur=[]; segments.push(cur); }
        cur.push(nm);
      }
    }
    // Prefer starting from a real user turn (drop leading assistant/tool-only segment).
    while(segments.length&&segments[0].length&&segments[0][0].role!=='user')segments.shift();
    if(!segments.length)return {messages:[],droppedTurns:0,truncatedCount:truncatedCount};

    var selected=[];
    var count=0,total=0;
    var lastSeg=segments[segments.length-1];
    // Last segment may exceed message count only in extreme tool loops.
    var lastCopy=lastSeg.slice();
    while(lastCopy.length>maxMsgs){ lastCopy.shift(); }
    // Ensure last segment still contains the latest user message when possible.
    selected.push(lastCopy);
    count=lastCopy.length;
    total=aiSumMsgChars(lastCopy);
    for(var s=segments.length-2;s>=0;s--){
      var seg=segments[s];
      var sl=aiSumMsgChars(seg);
      if(count+seg.length>maxMsgs)break;
      if(total+sl>maxTotal)break;
      selected.unshift(seg);
      count+=seg.length;
      total+=sl;
    }
    var out=[];
    for(var si=0;si<selected.length;si++)for(var mi=0;mi<selected[si].length;mi++)out.push(selected[si][mi]);

    // If the single current turn alone exceeds the total character budget,
    // shrink the largest tool/assistant messages (never silently drop the user
    // request). This mainly protects against many huge tool results.
    var guard=0;
    while(total>maxTotal&&guard<40){
      guard++;
      var bestIdx=-1,bestLen=200;
      for(var oi=0;oi<out.length;oi++){
        var om=out[oi];
        if(om.role==='user')continue; // keep user request intact
        var len=String(om.content||'').length;
        if(len>bestLen){ bestLen=len; bestIdx=oi; }
      }
      if(bestIdx<0)break;
      var target=Math.max(180,bestLen-(total-maxTotal)-40);
      var old=String(out[bestIdx].content||'');
      var next=aiTruncateWithMarker(old,target,'…（过长已截断）');
      total-=old.length-next.length;
      out[bestIdx]=Object.assign({},out[bestIdx],{content:next});
      truncatedCount++;
    }
    // Final fail-safe: if still over budget, drop oldest messages while
    // keeping the latest user message and at least one message.
    var lastUserIdx=-1;
    for(var ui=out.length-1;ui>=0;ui--){ if(out[ui].role==='user'){ lastUserIdx=ui; break; } }
    while(total>maxTotal&&out.length>1){
      var dropIdx=lastUserIdx>0?0:-1;
      if(dropIdx<0)break;
      var dropped=out.shift();
      total-=String(dropped.content||'').length;
      lastUserIdx--;
    }
    while(out.length&&out[0].role!=='user')out.shift();
    var droppedTurns=segments.length-selected.length;
    if((out.length>maxMsgs))out=out.slice(-maxMsgs);
    return {messages:out,droppedTurns:droppedTurns>0?droppedTurns:0,truncatedCount:truncatedCount};
  }

  function aiBuildContinuationPrompt(existingText,kind){
    var zh=lang==='zh';
    var tail=String(existingText||'').slice(-AI_CONTINUATION_TAIL_CHARS);
    var head;
    if(kind==='recovery'){
      head=zh
        ? '[续写恢复指令] 上一次回复在生成途中中断。请紧接着下面已输出内容的末尾继续输出剩余内容。严格要求：不要重复已经输出的任何文字、标题、编号、列表或代码块，不要重新开始回答，不要解释，不要调用任何工具；如果内容已经完整结束，请不要输出任何内容。'
        : '[Continuation recovery] The previous reply was interrupted mid-stream. Continue exactly from the end of the already generated text below. Strictly do not repeat any existing text, headings, numbering, lists or code blocks, do not restart, do not explain, and do not call tools; if the reply is already complete, output nothing.';
    }else{
      head=zh
        ? '[自动续写指令] 上一段回复因为单次输出长度限制被截断。请紧接着下面已输出内容的末尾继续输出剩余内容。严格要求：不要重复已经输出的任何文字、标题、编号、列表或代码块，不要重新开始回答，不要解释，不要调用任何工具；如果内容已经完整结束，请不要输出任何内容。'
        : '[Continuation] The previous reply was cut off by the single-response output limit. Continue exactly from the end of the already generated text below. Strictly do not repeat any existing text, headings, numbering, lists or code blocks, do not restart, do not explain, and do not call tools; if the reply is already complete, output nothing.';
    }
    return head+'\n\n'+(zh?'已输出内容的末尾（仅供衔接，不要原样重复）：':'End of already generated text (for continuity only; do not repeat):')+'\n'+tail;
  }

  function aiBuildContinuationMessages(contextMessages,existingText,kind){
    var prompt=aiBuildContinuationPrompt(existingText,kind);
    var prepared=aiPrepareRequestMessages(contextMessages,{
      maxMessages:Math.max(1,AI_REQUEST_MAX_MESSAGES-1),
      maxTotalChars:Math.max(2000,AI_REQUEST_MAX_TOTAL_CHARS-prompt.length-16),
      maxMessageChars:AI_REQUEST_MAX_MESSAGE_CHARS
    });
    var out=prepared.messages.slice();
    out.push({role:'user',content:prompt});
    return out;
  }

  function aiMergeContinuation(existing,addition){
    existing=String(existing==null?'':existing);
    addition=String(addition==null?'':addition);
    if(!addition)return existing;
    if(!existing)return addition;
    var a=existing,b=addition;
    // Model restarted the whole reply from the beginning.
    if(a.length>=8&&b.startsWith(a))return a+b.slice(a.length);
    if(b.length>=8&&a.endsWith(b))return a;
    // Remove exact boundary overlap (largest suffix/prefix match >= 4 chars).
    var max=Math.min(a.length,b.length,12000);
    for(var k=max;k>=4;k--){
      if(a.slice(a.length-k)===b.slice(0,k)){ b=b.slice(k); break; }
    }
    if(!b)return a;
    // Remove duplicated leading lines already present at the end (headings,
    // table headers, list items) to avoid repeated chapters.
    var bLines=b.split('\n');
    var aTrim=a.replace(/\s+$/,'');
    var removed=0;
    while(bLines.length>1&&removed<5){
      var first=bLines[0].trim();
      if(first.length<4)break;
      var tailLines=aTrim.split('\n');
      var lastLine='';
      for(var ti=tailLines.length-1;ti>=0;ti--){ if(tailLines[ti].trim()){ lastLine=tailLines[ti].trim(); break; } }
      if(first!==lastLine)break;
      bLines.shift(); removed++;
      if(bLines.length&&!bLines[0].trim())bLines.shift();
    }
    if(removed)b=bLines.join('\n');
    return a+(b||'');
  }

  // Streaming generation turn with bounded auto-retry, idle timeout, cancel,
  // structured error logging, manual retry, and duplicate-safe history restore.
  function aiStartChatGeneration(ctx){
    if(aiBusy)return;
    var pwd=_getWsPassword();
    if(!pwd){
      aiOpenDock();
      aiRefreshLockState();
      aiSetStatus(aiErrorText('auth'));
      return;
    }
    ctx=ctx||{baseMessages:aiMessages.slice(),nodes:[]};
    if(!ctx.nodes)ctx.nodes=[];

    aiBusy=true;
    aiSetGeneratingUI(true);
    aiSetTurnState('sending');
    aiSetStatus(lang==='zh'?'正在生成回复…':'Generating reply…');

    var typing=aiShowTyping();
    if(typing&&typing._item)typing._item.setAttribute('data-state','sending');
    var bubble=null;
    var pending='';
    var streamRaw='';
    var rafId=0;
    var mdTrail=0;
    var lastMdPaint=0;
    var rounds=0;
    var turnDone=false;
    var turnCanceled=false;
    var pendingDelayTimer=null;
    var pendingDelayReject=null;
    var continuationCount=0;
    var continuationReasons=[];
    var lastFinishReason='';
    var lastActualModel='';
    var lastMaxTokens=null;
    var turnHadToolExecution=false;
    var toolRoundsInTurn=0;
    var turnStartedAt=Date.now();
    var toolCallCache=(ctx&&ctx.toolResultCache)?ctx.toolResultCache:{};
    if(ctx)ctx.toolResultCache=toolCallCache;
    var activeContinuationText='';
    var activeOrchestrator=null; // set per orchestration run (initial/manual continue)

    function clearTyping(){
      if(typing){
        var tw=typing._item||typing;
        if(tw&&tw.parentNode)tw.parentNode.removeChild(tw);
      }
      typing=null;
    }
    function nowMs(){
      return (window.performance&&performance.now)?performance.now():Date.now();
    }
    function paintStream(){
      if(!bubble)return;
      var near=aiIsNearBottom();
      aiUpdateBubbleMarkdown(bubble,streamRaw);
      if(near)aiScrollToEnd();
      lastMdPaint=nowMs();
    }
    function flushNow(){
      if(rafId){ cancelAnimationFrame(rafId); rafId=0; }
      if(mdTrail){ clearTimeout(mdTrail); mdTrail=0; }
      if(pending){ streamRaw+=pending; pending=''; }
      if(bubble)aiUpdateBubbleMarkdown(bubble,streamRaw);
    }
    function flushDelta(){
      rafId=0;
      if(!bubble||!pending)return;
      streamRaw+=pending;
      pending='';
      if(nowMs()-lastMdPaint>=70){
        if(mdTrail){ clearTimeout(mdTrail); mdTrail=0; }
        paintStream();
      }else if(!mdTrail){
        mdTrail=setTimeout(function(){
          mdTrail=0;
          if(!bubble)return;
          if(pending){
            if(!rafId)rafId=requestAnimationFrame(flushDelta);
          }else{
            paintStream();
          }
        },80);
      }
    }
    function onDelta(delta){
      if(!bubble){
        clearTyping();
        bubble=aiAddBubble('assistant','',{streaming:true});
        if(bubble&&bubble._item){
          bubble._item.setAttribute('data-state','sending');
          ctx.nodes.push(bubble._item);
        }
        streamRaw='';
        lastMdPaint=0;
      }
      pending+=delta;
      if(!rafId)rafId=requestAnimationFrame(flushDelta);
    }

    function attachAbortFlags(err,flags){
      if(err&&err.name==='AbortError'&&flags){
        if(flags.canceled)err.canceled=true;
        if(flags.timedOut)err.timedOut=true;
      }
      return err;
    }

    function attemptRound(roundIndex,attemptIndex,opts){
      opts=opts||{};
      var isContinuation=opts.mode==='continuation';
      var stage=opts.stage||(isContinuation?'continuation':(roundIndex>0?'tool_followup':'chat'));
      var requestId=aiNewRequestId();
      var started=Date.now();
      var timeoutMs=aiGetTimeoutMs();
      var controller=new AbortController();
      var flags={canceled:false,timedOut:false,lastActivity:Date.now()};
      var watchdog=null;
      var active={controller:controller,flags:flags,requestId:requestId,attempt:attemptIndex,round:roundIndex,startedAt:started,stage:stage};
      aiActiveRequest=active;
      function armWatchdog(){
        if(watchdog)clearTimeout(watchdog);
        watchdog=setTimeout(function(){
          if(flags.canceled)return;
          flags.timedOut=true;
          try{ controller.abort(); }catch(e){}
        },timeoutMs);
      }
      function onActivity(){
        flags.lastActivity=Date.now();
        armWatchdog();
      }
      armWatchdog();
      // Never hardcode a model name: the backend resolves the configured
      // provider/model so custom relay & D1 settings stay authoritative.
      var requestMessages=isContinuation
        ? (opts.messages||[])
        : aiPrepareRequestMessages(aiMessages).messages;
      var reqBody={
        messages:requestMessages,
        provider:aiProvider,
        tools_enabled:isContinuation?false:(rounds<AI_MAX_TOOL_ROUNDS),
        page_state:aiPageState(),
        requestId:requestId,
        session_id:aiGetSessionId()
      };
      if(isContinuation){
        reqBody.continuation=true;
        reqBody.skip_memory_extract=true;
      }
      return fetch(WORKER_API+'/api/v-ing-ai',{
        method:'POST',
        headers:{
          'Content-Type':'application/json',
          'X-Password':pwd,
          'X-Request-Id':requestId,
          'X-Session-Id':aiGetSessionId()
        },
        body:JSON.stringify(reqBody),
        signal:controller.signal
      }).then(function(res){
        if(!res.ok){
          return res.text().then(function(text){
            var j=null;
            try{ j=JSON.parse(text); }catch(e){}
            var err;
            if(j&&typeof j==='object'){
              err=aiClassifyHttp(res.status,j,res.headers);
            }else if(res.status===403){
              err=aiMkError('auth',{apiStatus:403});
            }else if(res.status===401){
              err=aiMkError('config',{apiStatus:401});
            }else if(res.status===429){
              err=aiMkError('busy',{apiStatus:429,retryable:true});
            }else if(res.status===408||res.status===504){
              err=aiMkError('timeout',{apiStatus:res.status,retryable:true});
            }else if(res.status>=500){
              err=aiMkError('busy',{apiStatus:res.status,retryable:true,errorCode:'http_'+res.status});
            }else{
              err=aiMkError('parse',{apiStatus:res.status,errorCode:'non_json_error',detail:'non-JSON error response'});
            }
            throw err;
          });
        }
        var ct='';
        try{ ct=(res.headers.get('Content-Type')||'').toLowerCase(); }catch(e){}
        if(ct.indexOf('text/event-stream')<0){
          throw aiMkError('parse',{apiStatus:res.status,errorCode:'unexpected_content_type',detail:'unexpected content type'});
        }
        var streamDelta=typeof opts.onDelta==='function'?opts.onDelta:(isContinuation?function(){}:onDelta);
        return aiConsumeStream(res,streamDelta,{onActivity:onActivity}).then(function(out){
          var us=null,actualModel='',maxTok=null;
          try{
            var u=res.headers.get('X-Upstream-Status');
            if(u){ var un=parseInt(u,10); if(isFinite(un))us=un; }
            actualModel=res.headers.get('X-Actual-Model')||'';
            var mt=parseInt(res.headers.get('X-Max-Tokens')||'',10);
            if(isFinite(mt)&&mt>0)maxTok=mt;
          }catch(e){}
          if(actualModel)lastActualModel=actualModel;
          if(maxTok!=null)lastMaxTokens=maxTok;
          return {
            text:out.text||'',
            toolCalls:out.toolCalls||[],
            finishReason:out.finishReason||'',
            sawDone:!!out.sawDone,
            parseErrors:out.parseErrors||0,
            requestId:requestId,
            durationMs:Date.now()-started,
            apiStatus:res.status,
            upstreamStatus:us,
            actualModel:actualModel,
            maxTokens:maxTok
          };
        });
      }).then(function(out){
        if(watchdog)clearTimeout(watchdog);
        if(aiActiveRequest===active)aiActiveRequest=null;
        return out;
      },function(err){
        if(watchdog)clearTimeout(watchdog);
        attachAbortFlags(err, flags);
        if(aiActiveRequest===active)aiActiveRequest=null;
        if(err){
          err.requestId=requestId;
          err.durationMs=Date.now()-started;
          err.stage=stage;
          if(!err.code)err.code=flags.timedOut?'idle_timeout':(flags.canceled?'canceled':'request_error');
        }
        throw err;
      });
    }

    function executeRound(roundIndex,opts){
      opts=opts||{};
      var attempt=0;
      var isContinuation=opts.mode==='continuation';
      function runAttempt(){
        if(turnCanceled)return Promise.reject(aiMkError('canceled',{canceled:true}));
        return attemptRound(roundIndex,attempt,opts).then(function(out){
          if(!out.toolCalls.length&&!String(out.text||'').trim()){
            throw aiMkError('empty',{
              apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
              requestId:out.requestId,durationMs:out.durationMs,
              errorCode:'empty_reply',retryable:true,detail:'empty completion',
              finishReason:out.finishReason
            });
          }
          aiLogEvent('info',{
            requestId:out.requestId,apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            durationMs:out.durationMs,errorType:'',attempt:attempt+1,
            finishReason:out.finishReason,sawDone:out.sawDone,
            stage:opts.stage||'',continuationCount:continuationCount,
            maxTokens:out.maxTokens,actualModel:out.actualModel
          });
          return out;
        }).catch(function(err){
          var meta=aiNormalizeError(err);
          var hasPartial=isContinuation?true:(streamRaw.trim().length>0);
          aiLogEvent(meta.canceled?'warn':'error',{
            requestId:(err&&err.requestId)||'',
            apiStatus:meta.apiStatus,
            upstreamStatus:meta.upstreamStatus,
            durationMs:(err&&err.durationMs!=null)?err.durationMs:null,
            errorType:meta.kind,
            errorMessage:meta.errorMessage||meta.errorCode,
            attempt:attempt+1,
            stage:(err&&err.stage)||opts.stage||'',
            finishReason:(err&&err.finishReason)||'',
            continuationCount:continuationCount
          });
          if(opts.allowAutoRetry!==false&&meta.retryable&&!meta.canceled&&!hasPartial&&attempt<AI_MAX_AUTO_RETRIES&&!turnCanceled&&!aiPageIsUnloading){
            var delay=AI_RETRY_BASE_DELAY_MS*Math.pow(2,attempt);
            attempt++;
            aiSetStatus(lang==='zh'?('请求失败，正在自动重试（'+attempt+'/'+AI_MAX_AUTO_RETRIES+'）…'):('Retrying automatically ('+attempt+'/'+AI_MAX_AUTO_RETRIES+')…'));
            aiLogEvent('warn',{
              requestId:(err&&err.requestId)||'',
              apiStatus:meta.apiStatus,
              upstreamStatus:meta.upstreamStatus,
              durationMs:(err&&err.durationMs!=null)?err.durationMs:null,
              errorType:'retry_scheduled',
              errorMessage:meta.kind,
              attempt:attempt,
              stage:(err&&err.stage)||opts.stage||''
            });
            return new Promise(function(resolve,reject){
              pendingDelayReject=function(){
                pendingDelayTimer=null;
                pendingDelayReject=null;
                reject(aiMkError('canceled',{canceled:true}));
              };
              pendingDelayTimer=setTimeout(function(){
                pendingDelayTimer=null;
                pendingDelayReject=null;
                resolve();
              },delay);
            }).then(runAttempt);
          }
          throw err;
        });
      }
      return runAttempt();
    }

    function ensureAssistantBubble(text,streaming){
      if(!bubble){
        clearTyping();
        bubble=aiAddBubble('assistant',text||'',{streaming:streaming!==false});
        if(bubble&&bubble._item){
          bubble._item.setAttribute('data-state','sending');
          ctx.nodes.push(bubble._item);
        }
        streamRaw=String(text||'');
        pending='';
        mdTrail=0;
        lastMdPaint=0;
      }
      return bubble;
    }

    function step(){
      return executeRound(rounds,{stage:rounds>0?'tool_followup':'chat'}).then(function(out){
        flushNow();
        lastFinishReason=out.finishReason||'';
        if(out.actualModel)lastActualModel=out.actualModel;
        if(out.maxTokens!=null)lastMaxTokens=out.maxTokens;
        if(out.text&&!streamRaw)streamRaw=out.text;
        if(out.finishReason==='content_filter'){
          var cfTag=aiMkError('content_filter',{
            apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            requestId:out.requestId,durationMs:out.durationMs,
            finishReason:'content_filter',errorCode:'content_filter',
            detail:'model content filter',retryable:false
          });
          cfTag.mergedPartial=streamRaw||out.text||'';
          throw cfTag;
        }
        if(out.toolCalls&&out.toolCalls.length){
          if(out.finishReason==='length'){
            var tlTag=aiMkError('truncated',{
              apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
              requestId:out.requestId,durationMs:out.durationMs,
              finishReason:'length',errorCode:'truncated_tool_call',
              detail:'tool call truncated by output limit',retryable:false
            });
            tlTag.mergedPartial=streamRaw||out.text||'';
            throw tlTag;
          }
          if(rounds<AI_MAX_TOOL_ROUNDS){
            rounds++;
            toolRoundsInTurn++;
            if(bubble)aiFinalizeBubble(bubble,streamRaw||out.text||'');
            aiMessages.push({role:'assistant',content:out.text||'',tool_calls:out.toolCalls});
            var notes=[];
            out.toolCalls.forEach(function(tc,tcIdx){
              if(turnCanceled)return;
              var fn=tc.function||{};
              var callId=tc.id||('call_'+rounds+'_'+tcIdx);
              var callKey=String(fn.name||'')+'|'+String(fn.arguments||'');
              // Per-turn idempotency: identical tool call repeated after a
              // retry/round must reuse the first result instead of mutating
              // report/mindmap data twice.
              if(Object.prototype.hasOwnProperty.call(toolCallCache,callKey)){
                var cachedResult=toolCallCache[callKey];
                turnHadToolExecution=true;
                aiMessages.push({
                  role:'tool',
                  tool_call_id:callId,
                  content:aiSerializeToolResult(cachedResult)
                });
                aiLogEvent('warn',{
                  errorType:'tool_call_deduped',
                  errorMessage:'identical tool call reused from turn cache',
                  stage:'tool_followup',continuationCount:continuationCount
                });
                return;
              }
              var result=aiRunTool(fn.name,fn.arguments,AI_USER_TURN_TEXT);
              turnHadToolExecution=true;
              if(result&&result.ok)toolCallCache[callKey]=result;
              // Tool results are clamped before entering history so a huge
              // result can never trigger a 400 on the next round.
              aiMessages.push({
                role:'tool',
                tool_call_id:callId,
                content:aiSerializeToolResult(result)
              });
              if(result&&result.ok)notes.push(aiToolNote(fn.name,result));
            });
            if(turnCanceled)throw aiMkError('canceled',{canceled:true});
            bubble=null;
            pending='';
            streamRaw='';
            clearTyping();
            if(notes.length){
              var al=aiAddActionLine(notes.join(' · '));
              if(al)ctx.nodes.push(al);
            }
            return step();
          }
          // Tool rounds exhausted but the model still returned tool_calls:
          // never treat this as an empty success.
          if(String(out.text||'').trim()){
            aiLogEvent('warn',{
              requestId:out.requestId,apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
              durationMs:out.durationMs,errorType:'tool_calls_ignored_at_limit',
              errorMessage:'tool_calls ignored after limit; using text',stage:'tool_followup',
              finishReason:out.finishReason,continuationCount:continuationCount
            });
            return out;
          }
          var tle=aiMkError('tool_limit',{
            apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            requestId:out.requestId,durationMs:out.durationMs,
            finishReason:out.finishReason||'tool_calls',errorCode:'tool_round_limit',
            detail:'tool call rounds exhausted',retryable:false
          });
          tle.mergedPartial=streamRaw||'';
          throw tle;
        }
        return out;
      });
    }

    function resultWithText(out,text){
      return {
        text:String(text==null?'':text),
        finishReason:out&&out.finishReason||'',
        sawDone:!!(out&&out.sawDone),
        requestId:out&&out.requestId||'',
        durationMs:out&&out.durationMs!=null?out.durationMs:null,
        apiStatus:out&&out.apiStatus!=null?out.apiStatus:null,
        upstreamStatus:out&&out.upstreamStatus!=null?out.upstreamStatus:null,
        actualModel:out&&out.actualModel||'',
        maxTokens:out&&out.maxTokens!=null?out.maxTokens:null
      };
    }

    function handleResult(out){
      return new Promise(function(resolve,reject){
        if(turnCanceled){ reject(aiMkError('canceled',{canceled:true})); return; }
        var text=String(out&&out.text!=null?out.text:(streamRaw||''));
        if(out&&out.actualModel)lastActualModel=out.actualModel;
        if(out&&out.maxTokens!=null)lastMaxTokens=out.maxTokens;
        lastFinishReason=(out&&out.finishReason)||lastFinishReason||'';
        var fr=(out&&out.finishReason)||'';
        if(fr==='content_filter'){
          var cfe=aiMkError('content_filter',{
            apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            requestId:out.requestId,durationMs:out.durationMs,
            finishReason:'content_filter',errorCode:'content_filter',
            detail:'model content filter',retryable:false
          });
          cfe.mergedPartial=text;
          reject(cfe); return;
        }
        if(fr==='length'){
          var maxCont=aiGetMaxContinuations();
          if(continuationCount<maxCont&&!turnCanceled&&!aiPageIsUnloading){
            runContinuation(text,'length').then(resolve,reject);
          }else{
            var tre=aiMkError('truncated',{
              apiStatus:out&&out.apiStatus,upstreamStatus:out&&out.upstreamStatus,
              requestId:out&&out.requestId,durationMs:out&&out.durationMs,
              finishReason:'length',errorCode:'continuation_limit',
              detail:'automatic continuation limit reached',retryable:false
            });
            tre.mergedPartial=text;
            reject(tre);
          }
          return;
        }
        if(!fr&&!(out&&out.sawDone)){
          reject(aiMkError('interrupted',{
            apiStatus:out&&out.apiStatus,upstreamStatus:out&&out.upstreamStatus,
            requestId:out&&out.requestId,durationMs:out&&out.durationMs,
            errorCode:'stream_incomplete',detail:'stream ended before completion',retryable:true
          }));
          return;
        }
        resolve(resultWithText(out,text));
      });
    }

    function runContinuation(existingText,reason){
      if(turnCanceled){
        var ce=aiMkError('canceled',{canceled:true});
        ce.mergedPartial=String(existingText||streamRaw||'');
        return Promise.reject(ce);
      }
      var existing=String(existingText==null?streamRaw:existingText);
      var maxCont=aiGetMaxContinuations();
      if(continuationCount>=maxCont){
        var ge=aiMkError(reason==='length'?'truncated':'busy',{
          finishReason:lastFinishReason,
          errorCode:reason==='length'?'continuation_limit':'recovery_limit',
          detail:'automatic continuation budget exhausted',retryable:false
        });
        ge.mergedPartial=existing;
        return Promise.reject(ge);
      }
      continuationCount++;
      continuationReasons.push(reason);
      streamRaw=existing;
      pending='';
      if(mdTrail){ clearTimeout(mdTrail); mdTrail=0; }
      if(rafId){ try{ cancelAnimationFrame(rafId); }catch(e){} rafId=0; }
      if(existing)ensureAssistantBubble(existing,true);
      if(bubble)aiUpdateBubbleMarkdown(bubble,existing);
      aiBusy=true;
      aiSetGeneratingUI(true);
      aiSetTurnState('recovering');
      aiSetStatus(reason==='length'
        ? (lang==='zh'?('内容较长，正在自动续写（'+continuationCount+'/'+maxCont+'）…'):('Reply is long — continuing automatically ('+continuationCount+'/'+maxCont+')…'))
        : (lang==='zh'?('连接中断，正在自动恢复续写（'+continuationCount+'/'+maxCont+'）…'):('Connection interrupted — recovering automatically ('+continuationCount+'/'+maxCont+')…')));
      aiLogEvent('warn',{
        errorType:reason==='length'?'continuation_scheduled':'recovery_scheduled',
        errorMessage:reason,stage:'continuation',
        finishReason:lastFinishReason,continuationCount:continuationCount
      });
      var msgs=aiBuildContinuationMessages(aiMessages,existing,reason==='length'?'length':'recovery');
      var attemptRaw='';
      var contOpts={
        mode:'continuation',messages:msgs,stage:'continuation',allowAutoRetry:false,
        onDelta:function(d){ attemptRaw+=d; }
      };
      return attemptRound(rounds,0,contOpts).then(function(out){
        if(out.actualModel)lastActualModel=out.actualModel;
        if(out.maxTokens!=null)lastMaxTokens=out.maxTokens;
        if(out.toolCalls&&out.toolCalls.length){
          aiLogEvent('warn',{
            requestId:out.requestId,apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            durationMs:out.durationMs,errorType:'continuation_tool_calls_ignored',
            errorMessage:'tool calls ignored during continuation',stage:'continuation',
            finishReason:out.finishReason,continuationCount:continuationCount
          });
        }
        var addition=String(out.text||attemptRaw||'');
        var merged=aiMergeContinuation(existing,addition);
        lastFinishReason=out.finishReason||'';
        streamRaw=merged; pending='';
        ensureAssistantBubble(merged,true);
        if(bubble)aiUpdateBubbleMarkdown(bubble,merged);
        mdTrail=0; rafId=0;
        if(turnCanceled){
          var ce2=aiMkError('canceled',{canceled:true,requestId:out.requestId,durationMs:out.durationMs});
          ce2.mergedPartial=merged;
          throw ce2;
        }
        aiLogEvent('info',{
          requestId:out.requestId,apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
          durationMs:out.durationMs,errorType:'',finishReason:out.finishReason,sawDone:out.sawDone,
          stage:'continuation',continuationCount:continuationCount,recovered:true,
          maxTokens:out.maxTokens,actualModel:out.actualModel
        });
        if(out.finishReason==='content_filter'){
          var cfe=aiMkError('content_filter',{
            apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            requestId:out.requestId,durationMs:out.durationMs,
            finishReason:'content_filter',errorCode:'content_filter',
            detail:'model content filter',retryable:false
          });
          cfe.mergedPartial=merged;
          throw cfe;
        }
        if(merged===existing){
          if(out.finishReason==='length'){
            var npe=aiMkError('truncated',{
              apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
              requestId:out.requestId,durationMs:out.durationMs,
              finishReason:'length',errorCode:'continuation_no_progress',
              detail:'continuation returned no new content',retryable:false
            });
            npe.mergedPartial=existing;
            throw npe;
          }
          aiLogEvent('warn',{
            requestId:out.requestId,apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            durationMs:out.durationMs,errorType:'continuation_no_progress',
            errorMessage:'continuation returned no new content',stage:'continuation',
            finishReason:out.finishReason,continuationCount:continuationCount
          });
          return resultWithText(out,existing);        }
        if(out.finishReason==='length'){
          if(continuationCount<aiGetMaxContinuations()&&!turnCanceled&&!aiPageIsUnloading){
            return runContinuation(merged,'length');
          }
          var nle=aiMkError('truncated',{
            apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            requestId:out.requestId,durationMs:out.durationMs,
            finishReason:'length',errorCode:'continuation_limit',
            detail:'automatic continuation limit reached',retryable:false
          });
          nle.mergedPartial=merged;
          throw nle;
        }
        return resultWithText(out,merged);
      },function(err){
        var addition=String(attemptRaw||'');
        var merged=existing;
        if(addition)merged=aiMergeContinuation(existing,addition);
        streamRaw=merged; pending='';
        if(merged){
          ensureAssistantBubble(merged,true);
          if(bubble)aiUpdateBubbleMarkdown(bubble,merged);
        }
        err=err||{};
        var meta=aiNormalizeError(err);
        aiLogEvent(meta.canceled?'warn':'error',{
          requestId:err.requestId||'',apiStatus:meta.apiStatus,upstreamStatus:meta.upstreamStatus,
          durationMs:err.durationMs!=null?err.durationMs:null,errorType:meta.kind,
          errorMessage:meta.errorMessage||meta.errorCode,stage:'continuation',
          finishReason:lastFinishReason,continuationCount:continuationCount
        });
        if(meta.canceled){
          try{ err.mergedPartial=merged; }catch(e){}
          throw err;
        }
        var canRecover=!!String(merged||'').trim()&&meta.retryable&&
          (meta.kind==='network'||meta.kind==='timeout'||meta.kind==='interrupted'||meta.kind==='busy')&&
          continuationCount<aiGetMaxContinuations()&&!turnCanceled&&!aiPageIsUnloading;
        if(canRecover){
          aiLogEvent('warn',{
            requestId:err.requestId||'',apiStatus:meta.apiStatus,upstreamStatus:meta.upstreamStatus,
            durationMs:err.durationMs!=null?err.durationMs:null,errorType:'recovery_scheduled',
            errorMessage:meta.kind,stage:'continuation',finishReason:lastFinishReason,
            continuationCount:continuationCount+1
          });
          return runContinuation(merged,'recovery');
        }
        try{ err.mergedPartial=merged; }catch(e){}
        throw err;
      });
    }

    function handleRunError(err){
      return new Promise(function(resolve,reject){
        try{ flushNow(); }catch(e){}
        var meta=aiNormalizeError(err);
        if(meta.canceled){ reject(err); return; }
        var hasPartial=String(streamRaw||'').trim().length>0;
        var maxCont=aiGetMaxContinuations();
        var canRecover=hasPartial&&meta.retryable&&
          (meta.kind==='network'||meta.kind==='timeout'||meta.kind==='interrupted'||meta.kind==='busy')&&
          continuationCount<maxCont&&!turnCanceled&&!aiPageIsUnloading;
        if(canRecover){
          aiLogEvent('warn',{
            requestId:err&&err.requestId||'',apiStatus:meta.apiStatus,upstreamStatus:meta.upstreamStatus,
            durationMs:err&&err.durationMs!=null?err.durationMs:null,errorType:'recovery_scheduled',
            errorMessage:meta.kind,stage:err&&err.stage||'',finishReason:lastFinishReason,
            continuationCount:continuationCount+1
          });
          runContinuation(streamRaw,'recovery').then(resolve,reject);
          return;
        }
        reject(err);
      });
    }

    function bindRetry(notice){
      if(!notice)return;
      var btn=notice.querySelector('.ai-retry-btn');
      if(!btn)return;
      btn.addEventListener('click',function(){
        if(aiBusy)return;
        retryTurn();
      });
    }

    function manualContinue(existingText,contextMessages,noticeToRemove){
      if(aiBusy)return;
      var rpwd=_getWsPassword();
      if(!rpwd){
        aiOpenDock();
        aiRefreshLockState();
        aiSetStatus(aiErrorText('auth'));
        return;
      }
      existingText=String(existingText||'');
      if(!existingText.trim())return;
      if(noticeToRemove){
        if(noticeToRemove.parentNode)noticeToRemove.parentNode.removeChild(noticeToRemove);
        if(ctx.nodes){
          var ni=ctx.nodes.indexOf(noticeToRemove);
          if(ni>=0)ctx.nodes.splice(ni,1);
        }
      }
      aiMessages=Array.isArray(contextMessages)?contextMessages.slice():aiMessages.slice();
      turnDone=false;
      turnCanceled=false;
      turnStartedAt=Date.now();
      continuationCount=0;
      continuationReasons=[];
      lastFinishReason='';
      streamRaw=existingText;
      pending='';
      clearTyping();
      ensureAssistantBubble(existingText,true);
      if(bubble&&bubble._item){
        bubble._item.classList.add('streaming');
        bubble._item.setAttribute('data-state','sending');
      }
      aiBusy=true;
      aiSetGeneratingUI(true);
      aiActiveTurnCancel=cancelCurrentTurn;
      aiSetTurnState('recovering');
      aiSetStatus(lang==='zh'?'正在继续生成剩余内容…':'Continuing generation…');
      aiLogEvent('info',{
        stage:'manual_continue',continuationCount:0,finishReason:lastFinishReason,
        recovered:false
      });
      var reason=(lastFinishReason==='length')?'length':'recovery';
      runContinuation(existingText,reason).then(function(res){
        finalizeSuccess(res.text,res);
      },function(err){
        finalizeFailure(err);
      });
    }

    function retryTurnWithoutTools(){
      if(aiBusy)return;
      var rpwd=_getWsPassword();
      if(!rpwd){
        aiOpenDock();
        aiRefreshLockState();
        aiSetStatus(aiErrorText('auth'));
        return;
      }
      ctx.nodes.forEach(function(n){
        if(n&&n.parentNode)n.parentNode.removeChild(n);
      });
      ctx.nodes=[];
      // Keep the user request + already executed tool calls/results, only
      // remove the failed assistant final answer. Tools are NOT re-executed.
      var lastUserIdx=-1;
      for(var i=aiMessages.length-1;i>=0;i--){ if(aiMessages[i].role==='user'){ lastUserIdx=i; break; } }
      if(aiMessages.length&&aiMessages.length-1>lastUserIdx){
        var last=aiMessages[aiMessages.length-1];
        if(last&&last.role==='assistant'&&!last.tool_calls)aiMessages.pop();
      }
      var regenPrompt=lang==='zh'
        ? '[重新生成指令] 请基于以上已经完成的工具结果，重新生成完整、准确的最终回复。不要重复调用或再次执行任何工具，不要重复修改任何数据，不要重新开始用户请求；直接输出最终回答。'
        : '[Regenerate] Using the tool results already completed above, generate a complete, accurate final reply. Do not call or execute any tools again, do not repeat any data mutations, and do not restart the user request; output only the final answer.';
      var prep=aiPrepareRequestMessages(aiMessages,{
        maxMessages:Math.max(1,AI_REQUEST_MAX_MESSAGES-1),
        maxTotalChars:Math.max(2000,AI_REQUEST_MAX_TOTAL_CHARS-regenPrompt.length-16),
        maxMessageChars:AI_REQUEST_MAX_MESSAGE_CHARS
      });
      var regenMsgs=prep.messages.slice();
      regenMsgs.push({role:'user',content:regenPrompt});
      turnDone=false;
      turnCanceled=false;
      turnStartedAt=Date.now();
      continuationCount=0;
      continuationReasons=[];
      lastFinishReason='';
      rounds=AI_MAX_TOOL_ROUNDS;
      streamRaw='';
      pending='';
      bubble=null;
      clearTyping();
      typing=aiShowTyping();
      if(typing&&typing._item)typing._item.setAttribute('data-state','sending');
      aiBusy=true;
      aiSetGeneratingUI(true);
      aiActiveTurnCancel=cancelCurrentTurn;
      aiSetTurnState('sending');
      aiSetStatus(lang==='zh'?'正在重新生成回复…':'Regenerating reply…');
      aiLogEvent('warn',{
        errorType:'regenerate_without_tools_scheduled',
        errorMessage:'tools already executed in this turn; regenerating answer without tools',
        stage:'regenerate',continuationCount:0
      });
      attemptRound(rounds,0,{
        mode:'continuation',messages:regenMsgs,stage:'regenerate',
        allowAutoRetry:false,onDelta:onDelta
      }).then(function(out){
        flushNow();
        lastFinishReason=out.finishReason||'';
        if(out.actualModel)lastActualModel=out.actualModel;
        if(out.maxTokens!=null)lastMaxTokens=out.maxTokens;
        if(!String(out.text||streamRaw||'').trim()){
          if(out.toolCalls&&out.toolCalls.length){
            throw aiMkError('tool_limit',{
              apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
              requestId:out.requestId,durationMs:out.durationMs,
              finishReason:out.finishReason||'tool_calls',errorCode:'tool_round_limit',
              detail:'model returned tool calls with tools disabled',retryable:false
            });
          }
          throw aiMkError('empty',{
            apiStatus:out.apiStatus,upstreamStatus:out.upstreamStatus,
            requestId:out.requestId,durationMs:out.durationMs,
            errorCode:'empty_reply',detail:'empty regenerated reply',retryable:true
          });
        }
        streamRaw=String(out.text||streamRaw||'');
        if(bubble)aiFinalizeBubble(bubble,streamRaw);
        return handleResult(resultWithText(out,streamRaw));
      }).then(function(res){
        finalizeSuccess(res.text,res);
      },function(err){
        handleRunError(err).then(function(res){
          finalizeSuccess(res.text,res);
        },function(e){
          finalizeFailure(e);
        });
      });
    }

    function retryTurn(){
      if(aiBusy)return;
      var rpwd=_getWsPassword();
      if(!rpwd){
        aiOpenDock();
        aiRefreshLockState();
        aiSetStatus(aiErrorText('auth'));
        return;
      }
      if(toolRoundsInTurn>0&&turnHadToolExecution){
        retryTurnWithoutTools();
        return;
      }
      // Remove only the failed/canceled fragments from this turn, restore the
      // exact history snapshot, and regenerate — the user message stays once.
      ctx.nodes.forEach(function(n){
        if(n&&n.parentNode)n.parentNode.removeChild(n);
      });
      ctx.nodes=[];
      aiMessages=ctx.baseMessages.slice();
      aiStartChatGeneration(ctx);
    }

    function finalizeSuccess(full,extra){
      if(turnDone)return;
      turnDone=true;
      aiActiveRequest=null;
      aiActiveTurnCancel=null;
      clearTyping();
      var finalText=String(full==null?'':full);
      streamRaw=finalText;
      pending='';
      if(mdTrail){ clearTimeout(mdTrail); mdTrail=0; }
      if(rafId){ cancelAnimationFrame(rafId); rafId=0; }
      if(!bubble){
        bubble=aiAddBubble('assistant',finalText);
        if(bubble&&bubble._item){
          bubble._item.setAttribute('data-state','success');
          ctx.nodes.push(bubble._item);
        }
      }else{
        aiFinalizeBubble(bubble,finalText);
        if(bubble&&bubble._item)bubble._item.setAttribute('data-state','success');
      }
      if(extra&&extra.finishReason)lastFinishReason=extra.finishReason;
      if(extra&&extra.actualModel)lastActualModel=extra.actualModel;
      if(extra&&extra.maxTokens!=null)lastMaxTokens=extra.maxTokens;
      if(finalText)aiMessages.push({role:'assistant',content:finalText});
      if(continuationCount>0&&ctx&&ctx.nodes){
        var hadRecovery=continuationReasons.indexOf('recovery')>=0;
        var noteText=hadRecovery
          ? (lang==='zh'
            ? ('连接中断后已自动恢复续写（共 '+continuationCount+' 次），内容已合并到当前回复')
            : ('Recovered automatically after an interruption ('+continuationCount+' continuation'+(continuationCount>1?'s':'')+'); merged into this reply'))
          : (lang==='zh'
            ? ('内容较长，已自动续写 '+continuationCount+' 次并合并到当前回复')
            : ('Long reply continued automatically ('+continuationCount+'×); merged into this reply'));
        var al=aiAddActionLine(noteText);
        if(al){ al.classList.add('ai-action-recovered'); ctx.nodes.push(al); }
      }
      if(finalText){ try{ aiSpeak(finalText); }catch(e){} }
      aiLogEvent('info',{
        requestId:(extra&&extra.requestId)||'',
        apiStatus:extra&&extra.apiStatus!=null?extra.apiStatus:null,
        upstreamStatus:extra&&extra.upstreamStatus!=null?extra.upstreamStatus:null,
        durationMs:Date.now()-turnStartedAt,
        errorType:'',stage:'complete',
        finishReason:lastFinishReason,
        sawDone:extra?!!extra.sawDone:false,
        continuationCount:continuationCount,
        recovered:continuationCount>0,
        maxTokens:lastMaxTokens,
        actualModel:lastActualModel
      });
      aiResetComposer();
      // Persist the completed (possibly merged/recovered) reply immediately so a
      // quick reload/navigation never loses it.
      aiPersistChatNow();
      aiSetTurnState('success');
      aiSetStatus('');
    }

    function finalizeFailure(err){
      if(turnDone)return;
      turnDone=true;
      aiActiveRequest=null;
      aiActiveTurnCancel=null;
      clearTyping();
      flushNow();
      var meta=aiNormalizeError(err);
      var partial=streamRaw||(bubble&&bubble._rawText)||(err&&err.mergedPartial)||'';
      if(bubble&&!String(partial).trim()){
        var bi=bubble._item;
        if(bi&&bi.parentNode)bi.parentNode.removeChild(bi);
        bubble=null;
        partial='';
        streamRaw='';
      }
      if(meta.canceled){
        if(partial){
          streamRaw=partial;
          if(!bubble){
            bubble=aiAddBubble('assistant',partial);
            if(bubble&&bubble._item)ctx.nodes.push(bubble._item);
          }
          aiFinalizeBubble(bubble,partial);
          if(bubble&&bubble._item)bubble._item.setAttribute('data-state','canceled');
          var lastC=aiMessages[aiMessages.length-1];
          if(!(lastC&&lastC.role==='assistant'&&lastC.content===partial)){
            aiMessages.push({role:'assistant',content:partial});
          }
        }
        var cContext=partial?aiMessages.slice(0,-1):aiMessages.slice();
        var cnoticeRef=null;
        var cnotice=aiAddTurnNotice('canceled',aiErrorText('canceled'),ctx,{
          partial:partial,
          onContinue:partial?function(){ manualContinue(partial,cContext,cnoticeRef); }:null
        });
        cnoticeRef=cnotice;
        bindRetry(cnotice);
        aiResetComposer();
        aiPersistChatNow();
        aiSetTurnState('canceled');
        aiSetStatus(aiErrorText('canceled'));
        return;
      }
      if(partial){
        streamRaw=partial;
        if(!bubble){
          bubble=aiAddBubble('assistant',partial);
          if(bubble&&bubble._item)ctx.nodes.push(bubble._item);
        }
        aiFinalizeBubble(bubble,partial);
        if(bubble&&bubble._item)bubble._item.setAttribute('data-state','failed');
        var lastP=aiMessages[aiMessages.length-1];
        if(!(lastP&&lastP.role==='assistant'&&lastP.content===partial)){
          aiMessages.push({role:'assistant',content:partial});
        }
      }
      var contextMsgs=partial?aiMessages.slice(0,-1):aiMessages.slice();
      var msgText=aiErrorText(meta.kind,meta);
      var noticeRef=null;
      var notice=aiAddTurnNotice('error',msgText,ctx,{
        partial:partial,
        onContinue:partial?function(){ manualContinue(partial,contextMsgs,noticeRef); }:null
      });
      noticeRef=notice;
      bindRetry(notice);
      aiLogEvent('error',{
        requestId:(err&&err.requestId)||'',
        apiStatus:meta.apiStatus,
        upstreamStatus:meta.upstreamStatus,
        durationMs:(err&&err.durationMs!=null)?err.durationMs:null,
        errorType:meta.kind,
        errorMessage:meta.errorMessage||meta.errorCode,
        stage:(err&&err.stage)||'',
        finishReason:lastFinishReason,
        continuationCount:continuationCount
      });
      aiResetComposer();
      // Always flush immediately: this persists the user message and any
      // partial assistant content even before the debounce timer fires.
      aiPersistChatNow();
      aiSetTurnState('failed');
      aiSetStatus(msgText);
    }

    function cancelCurrentTurn(){
      if(turnDone)return;
      turnCanceled=true;
      if(pendingDelayTimer){ clearTimeout(pendingDelayTimer); pendingDelayTimer=null; }
      if(pendingDelayReject){ var rj=pendingDelayReject; pendingDelayReject=null; rj(); }
      if(aiActiveRequest&&aiActiveRequest.flags){
        aiActiveRequest.flags.canceled=true;
        try{ aiActiveRequest.controller.abort(); }catch(e){}
      }
    }
    aiActiveTurnCancel=cancelCurrentTurn;

    step().then(handleResult).then(function(res){
      finalizeSuccess(res.text,res);
    },function(err){
      handleRunError(err).then(function(res){
        finalizeSuccess(res.text,res);
      },function(e){
        finalizeFailure(e);
      });
    });
  }

  /* ================================================================
     Vmi Image Upload & Vision Recognition (structured, confirm-first)
     ================================================================ */
  var AI_IMAGE_TYPES=['image/jpeg','image/png','image/webp'];
  var AI_IMAGE_MAX_BYTES=10*1024*1024;
  var AI_IMAGE_MAX_DATA_CHARS=6*1024*1024;
  var AI_IMAGE_MAX_DIM=1600;
  var aiImageState=null;
  var aiDragDepth=0;

  function aiFormatBytes(n){
    n=Number(n)||0;
    if(n<1024)return n+' B';
    if(n<1024*1024)return (n/1024).toFixed(n<10240?1:0)+' KB';
    return (n/1024/1024).toFixed(2)+' MB';
  }

  function aiImageFail(msg){
    aiSetStatus(msg);
    if(aiChatLog)aiAddBubble('error',msg);
  }

  function aiInferImageType(file){
    var t=((file&&file.type)||'').toLowerCase();
    if(t)return t;
    var n=((file&&file.name)||'').toLowerCase();
    if(/\.jpe?g$/.test(n))return 'image/jpeg';
    if(/\.png$/.test(n))return 'image/png';
    if(/\.webp$/.test(n))return 'image/webp';
    return '';
  }

  function aiRenderAttachment(){
    var card=document.getElementById('aiAttachCard');
    var thumb=document.getElementById('aiAttachThumb');
    var nameEl=document.getElementById('aiAttachName');
    var sizeEl=document.getElementById('aiAttachSize');
    if(!card)return;
    if(!aiImageState){
      card.hidden=true;
      if(thumb)thumb.removeAttribute('src');
      if(nameEl)nameEl.textContent='';
      if(sizeEl)sizeEl.textContent='';
      return;
    }
    if(thumb)thumb.src=aiImageState.dataUrl;
    if(nameEl)nameEl.textContent=aiImageState.name;
    if(sizeEl)sizeEl.textContent=aiFormatBytes(aiImageState.size);
    card.hidden=false;
  }

  function aiClearImageAttachment(){
    var st=aiImageState;
    aiImageState=null;
    aiRenderAttachment();
    ['aiImageInput','aiCameraInput'].forEach(function(id){
      var inp=document.getElementById(id);
      if(inp){ try{ inp.value=''; }catch(e){} }
    });
    if(st){ st.dataUrl=''; }
  }

  function aiHandleImageFile(file){
    if(!file)return;
    var zh=lang==='zh';
    var type=aiInferImageType(file);
    if(AI_IMAGE_TYPES.indexOf(type)<0){
      aiImageFail(zh?'不支持的图片格式，仅支持 JPG / PNG / WEBP。':'Unsupported image format. Only JPG / PNG / WEBP are allowed.');
      return;
    }
    if(file.size>AI_IMAGE_MAX_BYTES){
      aiImageFail(zh?'图片过大（'+aiFormatBytes(file.size)+'），最大支持 10MB。':'Image too large ('+aiFormatBytes(file.size)+'). Maximum is 10MB.');
      return;
    }
    if(file.size<=0){
      aiImageFail(zh?'图片文件为空或无法读取。':'The image file is empty or unreadable.');
      return;
    }
    var reader=new FileReader();
    reader.onerror=function(){
      aiImageFail(zh?'图片读取失败，请重试。':'Failed to read the image. Please try again.');
    };
    reader.onload=function(){
      aiPrepareImageData(String(reader.result||''),file,type);
    };
    try{ reader.readAsDataURL(file); }catch(e){
      aiImageFail(zh?'图片读取失败，请重试。':'Failed to read the image. Please try again.');
    }
  }

  function aiPrepareImageData(dataUrl,file,type){
    var zh=lang==='zh';
    if(!dataUrl){ aiImageFail(zh?'图片读取失败，请重试。':'Failed to read the image. Please try again.'); return; }
    var img=new Image();
    function decodeFail(){
      aiImageFail(zh?'无法解析该图片，请更换图片后重试。':'Could not decode the image. Try another file.');
    }
    img.onerror=decodeFail;
    img.onload=function(){
      try{
        var w=img.naturalWidth||img.width;
        var h=img.naturalHeight||img.height;
        if(!w||!h){ decodeFail(); return; }
        var outUrl=dataUrl,outMime=type;
        var needsResize=w>AI_IMAGE_MAX_DIM||h>AI_IMAGE_MAX_DIM;
        var tooBigForSend=dataUrl.length>AI_IMAGE_MAX_DATA_CHARS;
        if(needsResize||tooBigForSend||type==='image/webp'){
          var scale=Math.min(1,AI_IMAGE_MAX_DIM/Math.max(w,h));
          var cw=Math.max(1,Math.round(w*scale));
          var ch=Math.max(1,Math.round(h*scale));
          var canvas=document.createElement('canvas');
          canvas.width=cw; canvas.height=ch;
          var ctx=canvas.getContext('2d');
          ctx.fillStyle='#ffffff';
          ctx.fillRect(0,0,cw,ch);
          ctx.drawImage(img,0,0,cw,ch);
          outMime='image/jpeg';
          outUrl=canvas.toDataURL('image/jpeg',0.86);
          var dim=Math.max(cw,ch);
          while(outUrl.length>AI_IMAGE_MAX_DATA_CHARS&&dim>640){
            dim=Math.round(dim*0.75);
            var s2=dim/Math.max(cw,ch);
            var c2=document.createElement('canvas');
            c2.width=Math.max(1,Math.round(cw*s2));
            c2.height=Math.max(1,Math.round(ch*s2));
            var x2=c2.getContext('2d');
            x2.fillStyle='#ffffff';
            x2.fillRect(0,0,c2.width,c2.height);
            x2.drawImage(img,0,0,c2.width,c2.height);
            outUrl=c2.toDataURL('image/jpeg',0.8);
            outMime='image/jpeg';
          }
          w=canvas.width; h=canvas.height;
        }
        if(outUrl.length>AI_IMAGE_MAX_DATA_CHARS){
          aiImageFail(zh?'图片压缩后仍然过大，请更换更小的图片。':'Image is still too large after compression. Try a smaller image.');
          return;
        }
        var name=(file&&file.name)?String(file.name):(zh?'图片':'image');
        if(name.length>80)name=name.slice(0,77)+'...';
        aiImageState={dataUrl:outUrl,name:name,size:file.size||0,mime:outMime,width:w,height:h};
        aiRenderAttachment();
        aiSetStatus('');
        if(aiChatInput){ try{ aiChatInput.focus(); }catch(e){} }
      }catch(e){
        aiImageFail(zh?'图片处理失败，请重试。':'Failed to process the image. Please try again.');
      }
    };
    img.src=dataUrl;
  }

  function aiShowDropOverlay(on){
    var el=document.getElementById('aiDropOverlay');
    if(el)el.classList.toggle('show',!!on);
  }

  function aiVisionDefaultPromptText(){
    return lang==='zh'?'请识别这张图片':'Please read this image';
  }

  function aiVisionConfidenceInfo(conf){
    conf=Number(conf);
    if(!isFinite(conf))conf=60;
    if(conf>=80)return {level:'high',zh:'较高',en:'High'};
    if(conf>=55)return {level:'medium',zh:'中等',en:'Medium'};
    return {level:'low',zh:'较低',en:'Low'};
  }

  function aiVisionSummaryMarkdown(data,meta){
    var zh=lang==='zh';
    var ki=data.key_info||{};
    var cf=aiVisionConfidenceInfo(data.confidence);
    function join(arr){ return (arr&&arr.length)?arr.join('、'):(zh?'无':'None'); }
    var lines=[];
    lines.push((zh?'**图片识别结果**':'**Image recognition**')+((meta&&meta.name)?(' · '+meta.name):''));
    lines.push('');
    lines.push(zh?'**识别到的文字**':'**Recognized text**');
    lines.push('');
    lines.push(data.recognized_text||(zh?'（未识别到清晰文字）':'(No clear text detected)'));
    lines.push('');
    lines.push(zh?'**关键信息**':'**Key information**');
    lines.push('- '+(zh?'日期：':'Dates: ')+join(ki.dates));
    lines.push('- '+(zh?'人物：':'People: ')+join(ki.people));
    lines.push('- '+(zh?'数量：':'Quantities: ')+join(ki.quantities));
    lines.push('- '+(zh?'任务：':'Tasks: ')+join(ki.tasks));
    lines.push('- '+(zh?'场景：':'Scene: ')+(ki.scene||(zh?'未识别到':'Not detected')));
    lines.push('');
    lines.push(zh?'**置信度与不确定内容**':'**Confidence & uncertainties**');
    lines.push('- '+(zh?'置信度：':'Confidence: ')+data.confidence+'% ('+(zh?cf.zh:cf.en)+')');
    var unc=(data.uncertainties&&data.uncertainties.length)?data.uncertainties:[];
    if(unc.length){
      unc.forEach(function(u){ lines.push('- '+(zh?'不确定：':'Uncertain: ')+u); });
    }else{
      lines.push('- '+(zh?'未发现明显不确定内容':'No obvious uncertainties'));
    }
    lines.push('');
    lines.push(zh?'**简要描述**':'**Brief description**');
    lines.push(data.description||(zh?'（无描述）':'(No description)'));
    return lines.join('\n');
  }

  function aiVisionTargetLabel(target){
    var zh=lang==='zh';
    if(target==='report')return zh?'日报':'Daily report';
    if(target==='mindmap')return zh?'影视创作':'Mindmap';
    if(target==='plan')return zh?'计划表':'Plan';
    return target||'';
  }

  function aiVisionSuggestionDetail(s){
    var zh=lang==='zh';
    var a=(s&&s.args)||{};
    var lines=[];
    if(s&&s.tool==='update_streamer'){
      if(a.action==='set_count'){
        lines.push(zh?'操作：修改拍摄/剪辑数量':'Action: update count');
        lines.push((zh?'主播：':'Streamer: ')+a.name);
        lines.push((zh?'项目：':'Field: ')+(a.field==='shoot'?(zh?'拍摄':'Shoot'):(zh?'剪辑':'Edit'))+' → '+a.value);
        lines.push((zh?'月份：':'Month: ')+(a.month||(zh?'当前选中月份':'current selected month')));
      }else if(a.action==='rename'){
        lines.push(zh?'操作：重命名主播':'Action: rename streamer');
        lines.push((zh?'原名：':'Old name: ')+a.name+' → '+(zh?'新名：':'New name: ')+a.newName);
        if(a.month)lines.push((zh?'月份：':'Month: ')+a.month);
      }else if(a.action==='add'){
        lines.push(zh?'操作：新增主播':'Action: add streamer');
        lines.push((zh?'主播：':'Streamer: ')+a.name);
        if(a.month)lines.push((zh?'月份：':'Month: ')+a.month);
      }else if(a.action==='remove'){
        lines.push(zh?'操作：删除主播':'Action: remove streamer');
        lines.push((zh?'主播：':'Streamer: ')+a.name);
        if(a.month)lines.push((zh?'月份：':'Month: ')+a.month);
      }
    }else if(s&&s.tool==='update_mindmap'){
      var labels={add_phase:zh?'新增期数':'add phase',update_phase:zh?'更新期数':'update phase',delete_phase:zh?'删除期数':'delete phase',add_node:zh?'新增环节':'add node',update_node:zh?'更新环节':'update node',delete_node:zh?'删除环节':'delete node',add_item:zh?'新增条目':'add item',update_item:zh?'更新条目':'update item',delete_item:zh?'删除条目':'delete item'};
      lines.push((zh?'操作：':'Action: ')+(labels[a.action]||a.action));
      if(a.phase)lines.push((zh?'期数：':'Phase: ')+a.phase);
      if(a.node)lines.push((zh?'环节：':'Node: ')+a.node);
      if(a.item)lines.push((zh?'条目：':'Item: ')+a.item);
      if(a.title)lines.push((zh?'标题：':'Title: ')+a.title);
      if(a.centerTitle)lines.push((zh?'中心标题：':'Center title: ')+a.centerTitle);
      if(a.note)lines.push((zh?'内容：':'Content: ')+a.note);
    }
    return lines.join('\n');
  }

  // Client-side whitelist + shape check: only existing write tools can ever be
  // confirmed, and only after the user explicitly clicks "确认写入".
  function aiVisionSanitizeSuggestions(list){
    if(!Array.isArray(list))return [];
    var out=[];
    list.forEach(function(s){
      if(!s||typeof s!=='object')return;
      var tool=String(s.tool||'');
      var args=(s.args&&typeof s.args==='object')?s.args:null;
      if(!args)return;
      var summary=String(s.summary||'').slice(0,200);
      if(tool==='update_streamer'){
        var action=String(args.action||'');
        var name=String(args.name||'').trim();
        if(['set_count','rename','add','remove'].indexOf(action)<0||!name||name.length>40)return;
        var clean={action:action,name:name};
        if(action==='set_count'){
          var field=String(args.field||'');
          var val=Number(args.value);
          if((field!=='shoot'&&field!=='edit')||!isFinite(val)||val<0||val>1000000)return;
          clean.field=field;
          clean.value=Math.floor(val);
        }
        if(action==='rename'){
          var nn=String(args.newName||'').trim();
          if(!nn||nn.length>40)return;
          clean.newName=nn;
        }
        if(args.month&&/^\d{4}-\d{2}$/.test(String(args.month)))clean.month=String(args.month);
        out.push({target:'report',summary:summary||'写入主播日报',tool:tool,args:clean});
      }else if(tool==='update_mindmap'){
        var mapActs=['add_phase','update_phase','delete_phase','add_node','update_node','delete_node','add_item','update_item','delete_item'];
        var act=String(args.action||'');
        if(mapActs.indexOf(act)<0)return;
        var clean2={action:act};
        var limits={phase:120,node:120,item:160,title:200,note:4000,centerTitle:200};
        Object.keys(limits).forEach(function(k){
          if(args[k]!=null){
            var v=String(args[k]).slice(0,limits[k]);
            if(v)clean2[k]=v;
          }
        });
        if((act==='update_item'||act==='delete_item')&&!clean2.item)return;
        if(['add_node','update_node','delete_node','add_item','update_item','delete_item'].indexOf(act)>=0&&!clean2.node)return;
        out.push({target:'mindmap',summary:summary||'写入影视创作',tool:tool,args:clean2});
      }
      // target "plan" has no AI write tool — never executable here
    });
    return out.slice(0,4);
  }

  function aiVisionRunSuggestions(sugs, actionsEl, resultEl){
    var zh=lang==='zh';
    if(actionsEl)actionsEl.querySelectorAll('button').forEach(function(b){ b.disabled=true; });
    var notes=[],errors=[];
    sugs.forEach(function(s){
      var res;
      try{ res=aiRunTool(s.tool,JSON.stringify(s.args||{}),''); }
      catch(e){ res={ok:false,error:String((e&&e.message)||'failed')}; }
      if(res&&res.ok){
        notes.push(aiToolNote(s.tool,res));
      }else{
        var err=(res&&res.error)||'failed';
        if(err==='auth_required')err=zh?'工作台未解锁或登录已过期，请重新解锁后再试':'Workspace locked — unlock and try again';
        errors.push((zh?'写入失败：':'Write failed: ')+err);
      }
    });
    if(resultEl){
      resultEl.style.display='';
      if(errors.length&&notes.length){
        resultEl.className='ai-vision-write-result fail';
        resultEl.textContent=(zh?'部分成功：':'Partial: ')+notes.join('；')+'；'+errors.join('；');
      }else if(errors.length){
        resultEl.className='ai-vision-write-result fail';
        resultEl.textContent=errors.join('；');
      }else{
        resultEl.className='ai-vision-write-result ok';
        resultEl.textContent=(zh?'已写入：':'Written: ')+notes.join('；');
      }
    }
    if(notes.length)aiAddActionLine(notes.join(' · '));
    if(actionsEl)actionsEl.style.display='none';
  }

  function aiRenderVisionCard(bodyEl,data,meta){
    if(!bodyEl)return;
    var zh=lang==='zh';
    var d=document.createElement('div');
    d.className='ai-vision-card';

    var head=document.createElement('div');
    head.className='ai-vision-head';
    var title=document.createElement('span');
    title.className='ai-vision-title';
    title.innerHTML=AI_ICONS.scan;
    var tspan=document.createElement('span');
    tspan.textContent=zh?'图片识别结果':'Image recognition';
    title.appendChild(tspan);
    head.appendChild(title);
    if(meta&&meta.name){
      var file=document.createElement('span');
      file.className='ai-vision-file';
      file.textContent=meta.name;
      head.appendChild(file);
    }
    var cf=aiVisionConfidenceInfo(data.confidence);
    var badge=document.createElement('span');
    badge.className='ai-vision-badge '+cf.level;
    badge.textContent=(zh?'置信度 ':'Confidence ')+data.confidence+'% · '+(zh?cf.zh:cf.en);
    head.appendChild(badge);
    d.appendChild(head);

    var warnings=[];
    if(data.is_blurry)warnings.push(zh?'图片较模糊，部分内容可能识别不准确，请核对。':'The image is blurry; some details may be inaccurate.');
    if(data.is_incomplete)warnings.push(zh?'图片内容可能不完整（被截断或遮挡），未显示的部分不会被猜测。':'The image may be incomplete; missing parts were not guessed.');
    if(cf.level==='low')warnings.push(zh?'整体识别置信度较低，请谨慎使用以下结果。':'Overall confidence is low — treat the following result with caution.');
    if(warnings.length){
      var warn=document.createElement('div');
      warn.className='ai-vision-warn'+(cf.level==='low'?' danger':'');
      warn.innerHTML=AI_ICONS.alert;
      var wtext=document.createElement('span');
      wtext.textContent=warnings.join(' ');
      warn.appendChild(wtext);
      d.appendChild(warn);
    }

    function addSection(titleText,iconHtml){
      var sec=document.createElement('div');
      sec.className='ai-vision-sec';
      var st=document.createElement('div');
      st.className='ai-vision-sec-title';
      if(iconHtml)st.innerHTML=iconHtml;
      var sp=document.createElement('span');
      sp.textContent=titleText;
      st.appendChild(sp);
      sec.appendChild(st);
      d.appendChild(sec);
      return sec;
    }

    var secText=addSection(zh?'识别到的文字':'Recognized text',AI_ICONS.text);
    if(data.recognized_text){
      var pre=document.createElement('pre');
      pre.className='ai-vision-text';
      pre.textContent=data.recognized_text;
      secText.appendChild(pre);
    }else{
      var empty=document.createElement('div');
      empty.className='ai-vision-empty';
      empty.textContent=zh?'未识别到清晰文字':'No clear text detected';
      secText.appendChild(empty);
    }

    var secKey=addSection(zh?'关键信息':'Key information',AI_ICONS.key);
    var kv=document.createElement('div');
    kv.className='ai-vision-kv';
    var ki=data.key_info||{};
    function addRow(label,values,isScene){
      var row=document.createElement('div');
      row.className='ai-vision-kv-row';
      var k=document.createElement('div');
      k.className='ai-vision-kv-key';
      k.textContent=label;
      var v=document.createElement('div');
      v.className='ai-vision-kv-val';
      if(isScene){
        v.textContent=values||(zh?'未识别到':'Not detected');
        if(!values)v.style.color='var(--text-tertiary)';
      }else if(values&&values.length){
        var chips=document.createElement('div');
        chips.className='ai-vision-chips';
        values.forEach(function(x){
          var chip=document.createElement('span');
          chip.className='ai-vision-chip';
          chip.textContent=x;
          chips.appendChild(chip);
        });
        v.appendChild(chips);
      }else{
        v.textContent=zh?'未识别到':'Not detected';
        v.style.color='var(--text-tertiary)';
      }
      row.appendChild(k);
      row.appendChild(v);
      kv.appendChild(row);
    }
    addRow(zh?'日期':'Dates',ki.dates);
    addRow(zh?'人物':'People',ki.people);
    addRow(zh?'数量':'Quantities',ki.quantities);
    addRow(zh?'任务':'Tasks',ki.tasks);
    addRow(zh?'场景':'Scene',ki.scene,true);
    secKey.appendChild(kv);

    var secUnc=addSection(zh?'置信度与不确定内容':'Confidence & uncertainties',AI_ICONS.alert);
    if(data.uncertainties&&data.uncertainties.length){
      var ul=document.createElement('ul');
      ul.className='ai-vision-uncertain-list';
      data.uncertainties.forEach(function(u){
        var li=document.createElement('li');
        li.textContent=u;
        ul.appendChild(li);
      });
      secUnc.appendChild(ul);
    }else{
      var okNote=document.createElement('div');
      okNote.className='ai-vision-empty';
      okNote.textContent=zh?('未发现明显不确定内容（置信度 '+data.confidence+'%）'):('No obvious uncertainties (confidence '+data.confidence+'%)');
      secUnc.appendChild(okNote);
    }

    var secDesc=addSection(zh?'简要描述':'Brief description',AI_ICONS.desc);
    var dp=document.createElement('p');
    dp.className='ai-vision-desc';
    dp.textContent=data.description||(zh?'（无描述）':'(No description)');
    secDesc.appendChild(dp);

    var sugs=aiVisionSanitizeSuggestions(data.write_suggestions);
    if(sugs.length){
      var wbox=document.createElement('div');
      wbox.className='ai-vision-writes';
      var wt=document.createElement('div');
      wt.className='ai-vision-writes-title';
      wt.innerHTML=AI_ICONS.edit;
      var wts=document.createElement('span');
      wts.textContent=zh?'待写入内容（需你确认）':'Pending changes (needs your confirmation)';
      wt.appendChild(wts);
      wbox.appendChild(wt);
      var wn=document.createElement('div');
      wn.className='ai-vision-writes-note';
      wn.textContent=zh?'识别结果不会自动修改任何数据。请核对以下待写入内容，确认后才会调用对应工具写入。':'Recognition never modifies data automatically. Review the pending changes; nothing is written until you confirm.';
      wbox.appendChild(wn);
      sugs.forEach(function(s){
        var it=document.createElement('div');
        it.className='ai-vision-write-item';
        var top=document.createElement('div');
        top.className='ai-vision-write-top';
        var tag=document.createElement('span');
        tag.className='ai-vision-target-tag';
        tag.textContent=aiVisionTargetLabel(s.target);
        top.appendChild(tag);
        var sum=document.createElement('span');
        sum.className='ai-vision-write-summary';
        sum.textContent=s.summary||'';
        top.appendChild(sum);
        it.appendChild(top);
        var det=document.createElement('pre');
        det.className='ai-vision-write-detail';
        det.textContent=aiVisionSuggestionDetail(s);
        it.appendChild(det);
        wbox.appendChild(it);
      });
      var resEl=document.createElement('div');
      resEl.className='ai-vision-write-result';
      resEl.style.display='none';
      var acts=document.createElement('div');
      acts.className='ai-vision-write-actions';
      var okBtn=document.createElement('button');
      okBtn.type='button';
      okBtn.className='ai-vision-btn confirm';
      okBtn.textContent=zh?'确认写入':'Confirm write';
      var cancelBtn=document.createElement('button');
      cancelBtn.type='button';
      cancelBtn.className='ai-vision-btn cancel';
      cancelBtn.textContent=zh?'取消':'Cancel';
      okBtn.addEventListener('click',function(){
        aiVisionRunSuggestions(sugs,acts,resEl);
      });
      cancelBtn.addEventListener('click',function(){
        acts.style.display='none';
        resEl.style.display='';
        resEl.className='ai-vision-write-result canceled';
        resEl.textContent=zh?'已取消，未写入任何数据。':'Canceled — nothing was written.';
      });
      acts.appendChild(cancelBtn);
      acts.appendChild(okBtn);
      wbox.appendChild(acts);
      wbox.appendChild(resEl);
      d.appendChild(wbox);
    }

    bodyEl.innerHTML='';
    bodyEl.appendChild(d);
  }

  function aiVisionErrorCode(r){
    var d=(r&&r.data)||{};
    if(!r)return 'generic';
    if(r.status===403)return 'auth';
    if(r.status===429)return 'rate';
    if(r.status===413||d.error==='Image too large')return 'too_large';
    if(d.error==='Unsupported image format')return 'format';
    if(d.error==='Vision not configured'||d.error==='Invalid key')return 'config';
    if(d.error==='Model unavailable')return 'model';
    if(d.error==='Vision not supported')return 'vision_unsupported';
    if(d.error==='Timeout')return 'timeout';
    if(d.error==='Upstream unavailable'||d.error==='Upstream error'||d.error==='Invalid recognition result')return 'network';
    return 'generic';
  }

  function aiVisionErrorMessage(err){
    var zh=lang==='zh';
    var code=(err&&err.message)?err.message:'';
    if(err&&err.name==='AbortError')return zh?'图片识别超时，请稍后重试。':'Image recognition timed out. Please try again.';
    if(code==='auth')return aiErrorText('auth');
    if(code==='rate')return zh?'识别请求过于频繁，请稍等片刻再试。':'Too many recognition requests. Please try again shortly.';
    if(code==='too_large')return zh?'图片过大，请压缩后重试（最大支持 10MB）。':'Image is too large. Please compress it and retry (max 10MB).';
    if(code==='format')return zh?'不支持的图片格式，仅支持 JPG / PNG / WEBP。':'Unsupported image format. Only JPG / PNG / WEBP are supported.';
    if(code==='config')return zh?'视觉识别模型未配置：请前往「工作台 → 设置」填写 GPT (OpenAI) Key，并选择支持图片识别的模型（如 gpt-4o-mini）。':'Vision model is not configured. Add a GPT (OpenAI) key in Workspace → Settings with a vision-capable model (e.g. gpt-4o-mini).';
    if(code==='model')return zh?'当前 GPT 模型不可用或不支持图片识别，请在设置中更换为支持视觉的模型（如 gpt-4o-mini / gpt-4o）。':'The current GPT model is unavailable or does not support images. Switch to a vision-capable model (e.g. gpt-4o-mini / gpt-4o).';
    if(code==='vision_unsupported')return zh?'当前模型不支持图片输入，请更换支持视觉识别的模型。':'The current model does not accept images. Please select a vision-capable model.';
    if(code==='timeout'||code==='network')return zh?'图片识别失败：网络超时或服务暂不可用，请稍后重试。':'Image recognition failed: network timeout or service unavailable. Please retry.';
    return zh?'图片识别失败，请稍后重试。':'Image recognition failed. Please try again.';
  }

  function aiFinishVision(bubble,item,body,result,name,size){
    if(!bubble||!item||!body){ aiResetComposer(); return; }
    var summary=aiVisionSummaryMarkdown(result,{name:name});
    item.classList.remove('streaming');
    item._rawText=summary;
    item._visionData=result;
    item._visionMeta={name:name,size:size};
    bubble._rawText=summary;
    aiRenderVisionCard(body,result,{name:name});
    if(aiMessages)aiMessages.push({role:'assistant',content:summary});
    if(aiIsNearBottom())aiScrollToEnd();
    aiResetComposer();
  }

  function aiSendImage(img,text){
    if(!img||!img.dataUrl||aiBusy)return;
    var zh=lang==='zh';
    var pwd=_getWsPassword();
    if(!pwd){
      aiOpenDock();
      aiRefreshLockState();
      aiSetStatus(aiErrorText('auth'));
      return;
    }
    if(aiChatEmpty)aiChatEmpty.style.display='none';
    var baseText=text||aiVisionDefaultPromptText();
    AI_USER_TURN_TEXT=baseText;
    var quote=aiQuoteText||'';
    var tag=zh?'[图片] ':'[Image] ';
    var displayText=baseText+'\n'+tag+img.name;
    var userContent=aiComposeUserContent(quote,displayText);
    aiMessages.push({role:'user',content:userContent});
    aiAddBubble('user',userContent);
    aiPersistChat();
    aiChatInput.value='';
    aiChatInput.style.height='auto';
    if(quote)aiClearQuote();
    aiSaveDraftNow();

    var payload={
      image:img.dataUrl,
      mime:img.mime,
      lang:lang,
      note:baseText.slice(0,300),
      page_state:null
    };
    try{ payload.page_state=aiPageState(); }catch(e){}
    var imageName=img.name,imageSize=img.size;
    // Drop the preview + in-memory reference at once. The data URL only lives
    // in the serialized request body below and is never persisted anywhere.
    img.dataUrl='';
    aiClearImageAttachment();

    aiBusy=true;
    if(aiChatSendBtn)aiChatSendBtn.disabled=true;
    aiSetStatus('');

    var bubble=aiAddBubble('assistant','',{streaming:true});
    var item=bubble?bubble._item:null;
    var body=bubble?bubble.querySelector('.ai-msg-body'):null;
    if(body){
      var pend=document.createElement('div');
      pend.className='ai-vision-pending';
      pend.innerHTML='<span class="ai-vision-spin"></span>';
      var ptxt=document.createElement('span');
      ptxt.textContent=zh?'正在识别图片，请稍候…':'Reading the image…';
      pend.appendChild(ptxt);
      body.innerHTML='';
      body.appendChild(pend);
    }
    aiScrollToEnd();

    var controller=new AbortController();
    var watchdog=setTimeout(function(){ try{ controller.abort(); }catch(e){} },95000);
    var reqPromise;
    try{
      reqPromise=fetch(WORKER_API+'/api/v-ing-ai-vision',{
        method:'POST',
        headers:{'Content-Type':'application/json','X-Password':pwd},
        body:JSON.stringify(payload),
        signal:controller.signal
      });
    }catch(e){
      clearTimeout(watchdog);
      if(item&&item.parentNode)item.parentNode.removeChild(item);
      var msg=aiVisionErrorMessage(e);
      aiAddBubble('error',msg);
      aiResetComposer();
      aiSetStatus(msg);
      return;
    }
    // The request body is already serialized; release the image reference.
    payload.image='';
    payload=null;

    reqPromise.then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(data){
        return {ok:res.ok,status:res.status,data:data||{}};
      });
    }).then(function(r){
      clearTimeout(watchdog);
      if(!r||!r.ok||!r.data||!r.data.result){
        throw new Error(aiVisionErrorCode(r));
      }
      aiFinishVision(bubble,item,body,r.data.result,imageName,imageSize);
    }).catch(function(err){
      clearTimeout(watchdog);
      var message=aiVisionErrorMessage(err);
      if(item&&item.parentNode)item.parentNode.removeChild(item);
      aiAddBubble('error',message);
      aiResetComposer();
      aiSetStatus(message);
    });
  }

  function aiVisionInit(){
    var attachBtn=document.getElementById('aiAttachBtn');
    var cameraBtn=document.getElementById('aiCameraBtn');
    var fileInput=document.getElementById('aiImageInput');
    var camInput=document.getElementById('aiCameraInput');
    var removeBtn=document.getElementById('aiAttachRemove');
    if(attachBtn&&fileInput){
      attachBtn.addEventListener('click',function(){
        try{ fileInput.value=''; }catch(e){}
        fileInput.click();
      });
    }
    if(cameraBtn&&camInput){
      cameraBtn.addEventListener('click',function(){
        try{ camInput.value=''; }catch(e){}
        camInput.click();
      });
    }
    function onPick(e){
      var f=e.target&&e.target.files&&e.target.files[0];
      if(f)aiHandleImageFile(f);
    }
    if(fileInput)fileInput.addEventListener('change',onPick);
    if(camInput)camInput.addEventListener('change',onPick);
    if(removeBtn){
      removeBtn.addEventListener('click',function(){
        aiClearImageAttachment();
        aiSetStatus('');
      });
    }
    if(aiDock){
      function hasFiles(e){
        var dt=e.dataTransfer;
        if(!dt)return false;
        if(dt.files&&dt.files.length)return true;
        var types=dt.types||[];
        for(var i=0;i<types.length;i++){
          if(types[i]==='Files')return true;
        }
        return false;
      }
      aiDock.addEventListener('dragenter',function(e){
        if(!aiDockOpen||aiDock.classList.contains('ai-dock-locked'))return;
        if(!hasFiles(e))return;
        e.preventDefault();
        aiDragDepth++;
        aiShowDropOverlay(true);
      });
      aiDock.addEventListener('dragover',function(e){
        if(!aiDockOpen||aiDock.classList.contains('ai-dock-locked'))return;
        if(!hasFiles(e))return;
        e.preventDefault();
        try{ e.dataTransfer.dropEffect='copy'; }catch(err){}
        aiShowDropOverlay(true);
      });
      aiDock.addEventListener('dragleave',function(e){
        if(!hasFiles(e))return;
        aiDragDepth=Math.max(0,aiDragDepth-1);
        if(aiDragDepth===0)aiShowDropOverlay(false);
      });
      aiDock.addEventListener('drop',function(e){
        if(!hasFiles(e))return;
        e.preventDefault();
        aiDragDepth=0;
        aiShowDropOverlay(false);
        if(!aiDockOpen||aiDock.classList.contains('ai-dock-locked'))return;
        var f=null;
        var dt=e.dataTransfer;
        if(dt){
          if(dt.files&&dt.files.length)f=dt.files[0];
          else if(dt.items){
            for(var i=0;i<dt.items.length;i++){
              var it=dt.items[i];
              if(it&&it.kind==='file'){ f=it.getAsFile(); if(f)break; }
            }
          }
        }
        if(f)aiHandleImageFile(f);
      });
    }
    document.addEventListener('paste',function(e){
      if(!aiDockOpen||!aiDock||aiDock.classList.contains('ai-dock-locked'))return;
      var t=e.target;
      var inDock=aiDock.contains(t)||(document.activeElement&&aiDock.contains(document.activeElement));
      if(!inDock)return;
      var cd=e.clipboardData;
      if(!cd)return;
      var file=null;
      if(cd.items){
        for(var i=0;i<cd.items.length;i++){
          var it=cd.items[i];
          if(it&&it.kind==='file'){
            var f=it.getAsFile();
            if(f){ file=f; break; }
          }
        }
      }
      if(!file&&cd.files&&cd.files.length)file=cd.files[0];
      if(!file)return;
      var type=aiInferImageType(file);
      if(type&&AI_IMAGE_TYPES.indexOf(type)>=0){
        e.preventDefault();
        aiHandleImageFile(file);
      }
    });
  }

  /* ================================================================
     Vmi Window Manager · drag / resize / snap / remember layout
     ================================================================ */
  var AI_WIN_KEY_PREFIX='ving-vmi-window-v2-';
  var AI_SIDEBAR_DEFAULT=380;
  var aiWinState=null;
  var aiWinBucket='desktop';
  var aiWinAnimTimer=null;
  var aiWinSaveTimer=null;
  var aiWinDrag=null;
  var aiWinLastDragEnd=0;
  var aiSnapSide='';

  function aiWinBucketOf(w){
    w=w||window.innerWidth;
    if(w<700)return 'mobile';
    if(w<1100)return 'tablet';
    return 'desktop';
  }

  function aiWinMinW(){
    var vw=window.innerWidth;
    return Math.max(260,Math.min(340,vw-16));
  }

  function aiWinMinH(){
    var vh=window.innerHeight;
    return Math.max(220,Math.min(340,vh-16));
  }

  function aiWinDefaultRect(){
    var vw=window.innerWidth,vh=window.innerHeight;
    var b=aiWinBucket;
    if(b==='mobile'){
      var w=Math.max(Math.min(aiWinMinW(),vw),Math.min(vw-24,560));
      var h=Math.min(Math.max(320,Math.round(vh*0.7)),Math.max(240,vh-120));
      h=Math.min(h,Math.max(220,vh-24));
      var top=Math.max(8,Math.round(vh-80-h));
      return {left:Math.max(8,Math.round((vw-w)/2)),top:top,width:Math.round(w),height:Math.round(h)};
    }
    var dw=Math.min(380,vw-24);
    var dh=Math.min(540,Math.max(360,vh-140));
    if(b==='tablet')dh=Math.min(dh,Math.max(360,Math.round(vh*0.66)));
    return {
      left:Math.max(8,Math.round(vw-18-dw)),
      top:Math.max(8,Math.round(vh-88-dh)),
      width:Math.round(dw),
      height:Math.round(dh)
    };
  }

  function aiWinClampSideWidth(w){
    var vw=window.innerWidth;
    var min=Math.min(300,vw*0.5);
    var max=Math.min(680,Math.max(min,vw*0.6));
    w=Number(w)||AI_SIDEBAR_DEFAULT;
    return Math.round(Math.min(Math.max(w,min),max));
  }

  function aiWinClampRect(r){
    var vw=window.innerWidth,vh=window.innerHeight;
    var minW=aiWinMinW(),minH=aiWinMinH();
    var def=aiWinDefaultRect();
    var w=Number(r&&r.width); if(!isFinite(w)||w<=0)w=def.width;
    var h=Number(r&&r.height); if(!isFinite(h)||h<=0)h=def.height;
    w=Math.min(Math.max(w,minW),Math.max(minW,vw));
    h=Math.min(Math.max(h,minH),Math.max(minH,vh));
    var left=Number(r&&r.left); if(!isFinite(left))left=def.left;
    var top=Number(r&&r.top); if(!isFinite(top))top=def.top;
    left=Math.min(Math.max(0,left),Math.max(0,vw-w));
    top=Math.min(Math.max(0,top),Math.max(0,vh-h));
    return {left:Math.round(left),top:Math.round(top),width:Math.round(w),height:Math.round(h)};
  }

  function aiWinLoad(){
    aiWinBucket=aiWinBucketOf();
    var st=null;
    try{
      var raw=localStorage.getItem(AI_WIN_KEY_PREFIX+aiWinBucket);
      if(raw)st=JSON.parse(raw);
    }catch(e){}
    if(!st||typeof st!=='object')st={};
    var def=aiWinDefaultRect();
    aiWinState={
      mode:(st.mode==='left'||st.mode==='right')?st.mode:'free',
      maximized:!!st.maximized,
      minimized:!!st.minimized,
      open:!!st.open,
      rect:(st.rect&&typeof st.rect==='object')?st.rect:def,
      sideWidth:Number(st.sideWidth)||AI_SIDEBAR_DEFAULT
    };
    if(aiWinBucket==='mobile')aiWinState.mode='free';
    aiWinState.rect=aiWinClampRect(aiWinState.rect);
    aiWinState.sideWidth=aiWinClampSideWidth(aiWinState.sideWidth);
  }

  function aiWinSave(){
    if(aiWinSaveTimer){ clearTimeout(aiWinSaveTimer); aiWinSaveTimer=null; }
    if(!aiWinState)return;
    try{
      localStorage.setItem(AI_WIN_KEY_PREFIX+aiWinBucket,JSON.stringify({
        mode:aiWinState.mode,
        maximized:aiWinState.maximized,
        minimized:aiWinState.minimized,
        open:aiWinState.open,
        rect:aiWinState.rect,
        sideWidth:aiWinState.sideWidth
      }));
    }catch(e){}
  }

  function aiWinScheduleSave(){
    if(aiWinSaveTimer)clearTimeout(aiWinSaveTimer);
    aiWinSaveTimer=setTimeout(function(){ aiWinSaveTimer=null; aiWinSave(); },180);
  }

  function aiWinSyncControlUI(){
    var maxBtn=document.getElementById('aiMaxBtn');
    if(maxBtn&&aiWinState){
      var maxed=!!aiWinState.maximized;
      var zh=lang==='zh';
      maxBtn.setAttribute('data-cn-title',maxed?'还原':'最大化');
      maxBtn.setAttribute('data-en-title',maxed?'Restore':'Maximize');
      var t=maxed?(zh?'还原':'Restore'):(zh?'最大化':'Maximize');
      maxBtn.setAttribute('title',t);
      maxBtn.setAttribute('aria-label',t);
    }
  }

  function aiWinSyncSnapShift(){
    var body=document.body;
    var snapped=!!(aiWinState&&aiDockOpen&&!aiWinState.maximized&&(aiWinState.mode==='left'||aiWinState.mode==='right'));
    body.classList.toggle('vmi-snap-left',snapped&&aiWinState.mode==='left');
    body.classList.toggle('vmi-snap-right',snapped&&aiWinState.mode==='right');
    if(snapped){
      document.documentElement.style.setProperty('--vmi-side-w',aiWinState.sideWidth+'px');
    }else{
      document.documentElement.style.removeProperty('--vmi-side-w');
    }
  }

  function aiWinApplyLayout(animate){
    if(!aiDock||!aiWinState)return;
    var vw=window.innerWidth,vh=window.innerHeight;
    aiDock.classList.add('ai-managed');
    if(animate){
      aiDock.classList.add('ai-anim');
      if(aiWinAnimTimer)clearTimeout(aiWinAnimTimer);
      aiWinAnimTimer=setTimeout(function(){
        if(aiDock)aiDock.classList.remove('ai-anim');
        aiWinAnimTimer=null;
      },340);
    }else if(!aiWinAnimTimer){
      aiDock.classList.remove('ai-anim');
    }
    aiDock.classList.remove('snap-left','snap-right','ai-maximized');
    var r;
    if(aiWinState.maximized){
      aiDock.classList.add('ai-maximized');
      r={left:0,top:0,width:vw,height:vh};
    }else if(aiWinState.mode==='left'||aiWinState.mode==='right'){
      aiWinState.sideWidth=aiWinClampSideWidth(aiWinState.sideWidth);
      var sw=aiWinState.sideWidth;
      r={left:aiWinState.mode==='left'?0:(vw-sw),top:0,width:sw,height:vh};
      aiDock.classList.add('snap-'+aiWinState.mode);
    }else{
      aiWinState.rect=aiWinClampRect(aiWinState.rect);
      r=aiWinState.rect;
    }
    aiDock.style.left=r.left+'px';
    aiDock.style.top=r.top+'px';
    aiDock.style.width=r.width+'px';
    aiDock.style.height=r.height+'px';
    aiDock.style.maxHeight='none';
    aiWinSyncSnapShift();
    aiWinSyncControlUI();
  }

  function aiWinHandleOpen(){
    if(!aiWinState)return;
    aiWinState.open=true;
    aiWinState.minimized=false;
    aiWinApplyLayout(false);
    aiWinSave();
  }

  function aiWinHandleClose(minimized){
    if(!aiWinState)return;
    aiWinState.open=false;
    aiWinState.minimized=!!minimized;
    aiWinSyncSnapShift();
    aiHideSelToolbar();
    aiCloseCopyMenu();
    aiWinHideSnapPreview();
    aiShowDropOverlay(false);
    aiDragDepth=0;
    aiWinSave();
  }

  function aiWinAfterUnlock(){
    if(aiDock)aiRefreshLockState();
    if(aiWinState&&aiWinState.open&&!aiWinState.minimized&&!aiDockOpen)aiOpenDock();
  }

  function aiMinimizeDock(){
    if(!aiDock)return;
    aiDockOpen=false;
    aiDock.classList.remove('open');
    aiDock.setAttribute('aria-hidden','true');
    if(aiFab){
      aiFab.classList.remove('active');
      aiFab.setAttribute('aria-expanded','false');
    }
    aiWinHandleClose(true);
  }

  function aiResetWindowLayout(){
    if(!aiWinState)return;
    aiWinState.mode='free';
    aiWinState.maximized=false;
    aiWinState.minimized=false;
    aiWinState.rect=aiWinDefaultRect();
    aiWinState.sideWidth=AI_SIDEBAR_DEFAULT;
    aiWinApplyLayout(true);
    aiWinSave();
  }

  function aiWinSetMaximized(on){
    if(!aiWinState)return;
    aiWinState.maximized=!!on;
    aiWinApplyLayout(true);
    aiWinSave();
  }

  function aiWinShowSnapPreview(side){
    var l=document.getElementById('aiSnapLeft');
    var r=document.getElementById('aiSnapRight');
    if(!l||!r)return;
    var sw=aiWinClampSideWidth(aiWinState?aiWinState.sideWidth:AI_SIDEBAR_DEFAULT);
    l.style.width=sw+'px';
    r.style.width=sw+'px';
    l.classList.toggle('show',side==='left');
    r.classList.toggle('show',side==='right');
    aiSnapSide=side||'';
  }

  function aiWinHideSnapPreview(){
    aiWinShowSnapPreview('');
  }

  function aiWinSnapTo(side){
    if(!aiWinState||(side!=='left'&&side!=='right'))return;
    if(aiWinState.mode==='free'&&aiWinState.rect&&aiWinState.rect.width){
      aiWinState.sideWidth=aiWinClampSideWidth(Math.min(Math.max(aiWinState.rect.width,320),520));
    }
    aiWinState.mode=side;
    aiWinState.maximized=false;
    aiWinApplyLayout(true);
    aiWinSave();
  }

  function aiWinOnHeadDown(e){
    if(!aiDock||!aiWinState)return;
    if(e.button!=null&&e.button!==0)return;
    if(aiWinState.maximized)return;
    var t=e.target;
    if(t&&t.closest&&t.closest('button,input,a,select,textarea,.ai-dock-provider,.ai-resize-h'))return;
    e.preventDefault();
    aiHideSelToolbar();
    aiCloseCopyMenu();
    aiWinHideSnapPreview();
    var head=e.currentTarget;
    var rect=aiDock.getBoundingClientRect();
    aiWinDrag={
      type:'move',
      pointerId:e.pointerId,
      target:head,
      startX:e.clientX,
      startY:e.clientY,
      grabX:e.clientX-rect.left,
      grabY:e.clientY-rect.top,
      width:rect.width,
      height:rect.height,
      snapStart:(aiWinState.mode==='left'||aiWinState.mode==='right')?aiWinState.mode:'',
      detached:false,
      moved:false,
      x:e.clientX,
      y:e.clientY,
      raf:0
    };
    try{ head.setPointerCapture(e.pointerId); }catch(err){}
    document.body.classList.add('ai-window-busy');
    aiDock.classList.remove('ai-anim');
  }

  function aiWinOnHandleDown(e){
    if(!aiDock||!aiWinState)return;
    if(e.button!=null&&e.button!==0)return;
    if(aiWinState.maximized)return;
    var handle=e.currentTarget;
    var dir=handle.getAttribute('data-resize');
    if(!dir)return;
    var snapped=(aiWinState.mode==='left'||aiWinState.mode==='right');
    if(snapped){
      if(aiWinState.mode==='left'&&dir!=='e')return;
      if(aiWinState.mode==='right'&&dir!=='w')return;
    }
    e.preventDefault();
    aiHideSelToolbar();
    aiCloseCopyMenu();
    aiWinHideSnapPreview();
    var rect=aiDock.getBoundingClientRect();
    aiWinDrag={
      type:'resize',
      pointerId:e.pointerId,
      target:handle,
      dir:dir,
      startX:e.clientX,
      startY:e.clientY,
      startLeft:rect.left,
      startTop:rect.top,
      width:rect.width,
      height:rect.height,
      snapStart:snapped?aiWinState.mode:'',
      moved:false,
      x:e.clientX,
      y:e.clientY,
      raf:0
    };
    try{ handle.setPointerCapture(e.pointerId); }catch(err){}
    document.body.classList.add('ai-window-busy');
    aiDock.classList.remove('ai-anim');
  }

  function aiWinOnPointerMove(e){
    if(!aiWinDrag||e.pointerId!==aiWinDrag.pointerId)return;
    var x=e.clientX,y=e.clientY;
    if(!aiWinDrag.moved){
      if(Math.abs(x-aiWinDrag.startX)+Math.abs(y-aiWinDrag.startY)<3)return;
      aiWinDrag.moved=true;
    }
    aiWinDrag.x=x;
    aiWinDrag.y=y;
    if(!aiWinDrag.raf){
      aiWinDrag.raf=requestAnimationFrame(function(){
        if(!aiWinDrag)return;
        aiWinDrag.raf=0;
        if(aiWinDrag.type==='move')aiWinApplyMove();
        else aiWinApplyResize();
      });
    }
  }

  function aiWinApplyMove(){
    var d=aiWinDrag;
    if(!d||!aiDock||!aiWinState)return;
    var vw=window.innerWidth,vh=window.innerHeight;
    var x=d.x,y=d.y;
    if(d.snapStart&&!d.detached){
      var inward=(d.snapStart==='left')?(x-d.startX):(d.startX-x);
      if(inward<26)return;
      d.detached=true;
      aiWinState.mode='free';
      aiDock.classList.remove('snap-left','snap-right');
      var freeRect=aiWinClampRect(aiWinState.rect);
      var fw=freeRect.width,fh=freeRect.height;
      var gx=Math.min(d.grabX,Math.max(0,fw-60));
      var gy=Math.min(d.grabY,Math.max(0,fh-40));
      d.grabX=gx;
      d.grabY=gy;
      d.width=fw;
      d.height=fh;
      aiWinState.rect={left:Math.round(x-gx),top:Math.round(y-gy),width:fw,height:fh};
      aiWinApplyLayout(false);
      return;
    }
    if(d.snapStart&&!d.detached)return;
    var w=d.width,h=d.height;
    var left=Math.round(x-d.grabX);
    var top=Math.round(y-d.grabY);
    left=Math.min(Math.max(0,left),Math.max(0,vw-w));
    top=Math.min(Math.max(0,top),Math.max(0,vh-h));
    aiWinState.mode='free';
    aiWinState.rect={left:left,top:top,width:w,height:h};
    aiDock.style.left=left+'px';
    aiDock.style.top=top+'px';
    aiDock.style.width=w+'px';
    aiDock.style.height=h+'px';
    var side='';
    if(aiWinBucket!=='mobile'&&!aiWinState.maximized){
      var edgeGap=30;
      if(x<=edgeGap)side='left';
      else if(x>=vw-edgeGap)side='right';
      else if(left<=10)side='left';
      else if(left+w>=vw-10)side='right';
    }
    aiWinShowSnapPreview(side);
  }

  function aiWinApplyResize(){
    var d=aiWinDrag;
    if(!d||!aiDock||!aiWinState)return;
    var vw=window.innerWidth,vh=window.innerHeight;
    if(d.snapStart){
      var sw=(d.snapStart==='left')?d.x:(vw-d.x);
      aiWinState.sideWidth=aiWinClampSideWidth(sw);
      aiWinApplyLayout(false);
      return;
    }
    var dx=d.x-d.startX;
    var dy=d.y-d.startY;
    var minW=aiWinMinW(),minH=aiWinMinH();
    var left=d.startLeft,top=d.startTop;
    var right=d.startLeft+d.width,bottom=d.startTop+d.height;
    var useW=d.dir.indexOf('w')>=0,useE=d.dir.indexOf('e')>=0;
    var useN=d.dir.indexOf('n')>=0,useS=d.dir.indexOf('s')>=0;
    if(useE)right=Math.min(vw,Math.max(left+minW,right+dx));
    if(useS)bottom=Math.min(vh,Math.max(top+minH,bottom+dy));
    if(useW)left=Math.max(0,Math.min(right-minW,left+dx));
    if(useN)top=Math.max(0,Math.min(bottom-minH,top+dy));
    var w=Math.max(minW,Math.min(right-left,vw));
    var h=Math.max(minH,Math.min(bottom-top,vh));
    if(left+w>vw)left=Math.max(0,vw-w);
    if(top+h>vh)top=Math.max(0,vh-h);
    aiWinState.mode='free';
    aiWinState.maximized=false;
    aiWinState.rect={left:Math.round(left),top:Math.round(top),width:Math.round(w),height:Math.round(h)};
    aiDock.style.left=aiWinState.rect.left+'px';
    aiDock.style.top=aiWinState.rect.top+'px';
    aiDock.style.width=aiWinState.rect.width+'px';
    aiDock.style.height=aiWinState.rect.height+'px';
  }

  function aiWinOnPointerUp(e){
    if(!aiWinDrag||e.pointerId!==aiWinDrag.pointerId)return;
    var d=aiWinDrag;
    if(d.raf){ cancelAnimationFrame(d.raf); d.raf=0; }
    if(d.moved){
      d.x=e.clientX;
      d.y=e.clientY;
      if(d.type==='move')aiWinApplyMove();
      else aiWinApplyResize();
    }
    try{ d.target.releasePointerCapture(e.pointerId); }catch(err){}
    document.body.classList.remove('ai-window-busy');
    var side=aiSnapSide;
    aiWinHideSnapPreview();
    aiWinDrag=null;
    if(d.moved)aiWinLastDragEnd=Date.now();
    if(d.type==='move'&&d.moved){
      if(side&&!(d.snapStart&&!d.detached)){
        aiWinSnapTo(side);
      }else{
        aiWinScheduleSave();
      }
    }else if(d.type==='resize'&&d.moved){
      aiWinScheduleSave();
    }
  }

  function aiWinOnHeadDblClick(e){
    var t=e.target;
    if(t&&t.closest&&t.closest('button,input,a,select,textarea,.ai-dock-provider,.ai-resize-h'))return;
    if(Date.now()-aiWinLastDragEnd<260)return;
    if(aiWinDrag&&aiWinDrag.moved)return;
    if(!aiWinState)return;
    aiWinSetMaximized(!aiWinState.maximized);
  }

  function aiWinOnViewportResize(){
    if(!aiWinState)return;
    aiHideSelToolbar();
    aiCloseCopyMenu();
    var nb=aiWinBucketOf();
    if(nb!==aiWinBucket){
      var keepOpen=aiWinState.open;
      var keepMin=aiWinState.minimized;
      aiWinSave();
      aiWinBucket=nb;
      aiWinLoad();
      aiWinState.open=keepOpen;
      aiWinState.minimized=keepMin;
      if(nb==='mobile')aiWinState.mode='free';
      aiWinApplyLayout(false);
      aiWinSave();
    }else{
      aiWinApplyLayout(false);
    }
  }

  function aiOnLangChange(){
    document.querySelectorAll('[data-cn-title][data-en-title]').forEach(function(el){
      var t=lang==='zh'?el.getAttribute('data-cn-title'):el.getAttribute('data-en-title');
      el.setAttribute('title',t);
      el.setAttribute('aria-label',t);
    });
    document.querySelectorAll('.ai-copy-feedback').forEach(function(el){
      var btn=el.parentNode;
      if(btn&&btn.classList.contains('failed'))el.textContent=lang==='zh'?'复制失败':'Copy failed';
      else el.textContent=lang==='zh'?'已复制':'Copied';
    });
    document.querySelectorAll('.ai-copy-label').forEach(function(el){
      var btn=el.parentNode;
      if(btn&&btn.classList.contains('failed'))el.textContent=lang==='zh'?'复制失败':'Copy failed';
      else el.textContent=lang==='zh'?'已复制':'Copied';
    });
    aiWinSyncControlUI();
    aiSyncQuoteToggleText();
    aiUpdateRetryLabels();
    if(aiChatLog){
      aiChatLog.querySelectorAll('.ai-msg-item-assistant').forEach(function(item){
        if(item.classList.contains('streaming'))return;
        var bubble=item.querySelector('.ai-msg');
        if(!bubble)return;
        var body=bubble.querySelector('.ai-msg-body');
        if(item._visionData){
          if(body)aiRenderVisionCard(body,item._visionData,item._visionMeta||{});
          var vs=aiVisionSummaryMarkdown(item._visionData,item._visionMeta||{});
          item._rawText=vs;
          bubble._rawText=vs;
          return;
        }
        if(item._rawText!=null&&bubble._rawText!=null){
          if(body)body.innerHTML=aiRenderMarkdown(item._rawText);
        }
      });
    }
  }

  function aiWinInit(){
    if(!aiDock)return;
    aiSelToolbar=document.getElementById('aiSelToolbar');
    aiCopyMenu=document.getElementById('aiCopyMenu');
    aiWinLoad();
    aiWinApplyLayout(false);
    aiRestoreDraft();
    aiVisionInit();

    // Window controls
    var head=document.getElementById('aiDockHead');
    if(head){
      head.addEventListener('pointerdown',aiWinOnHeadDown);
      head.addEventListener('pointermove',aiWinOnPointerMove);
      head.addEventListener('pointerup',aiWinOnPointerUp);
      head.addEventListener('pointercancel',aiWinOnPointerUp);
      head.addEventListener('dblclick',aiWinOnHeadDblClick);
      head.addEventListener('dragstart',function(e){ e.preventDefault(); });
    }
    aiDock.querySelectorAll('.ai-resize-h').forEach(function(h){
      h.addEventListener('pointerdown',aiWinOnHandleDown);
      h.addEventListener('pointermove',aiWinOnPointerMove);
      h.addEventListener('pointerup',aiWinOnPointerUp);
      h.addEventListener('pointercancel',aiWinOnPointerUp);
    });
    var resetBtn=document.getElementById('aiResetBtn');
    if(resetBtn)resetBtn.addEventListener('click',aiResetWindowLayout);
    var minBtn=document.getElementById('aiMinBtn');
    if(minBtn)minBtn.addEventListener('click',aiMinimizeDock);
    var maxBtn=document.getElementById('aiMaxBtn');
    if(maxBtn)maxBtn.addEventListener('click',function(){
      if(aiWinState)aiWinSetMaximized(!aiWinState.maximized);
    });

    // Quote card
    var qCard=document.getElementById('aiQuoteCard');
    var qToggle=document.getElementById('aiQuoteToggle');
    var qCancel=document.getElementById('aiQuoteCancel');
    if(qToggle)qToggle.addEventListener('click',function(){
      if(qCard){ qCard.classList.toggle('expanded'); aiSyncQuoteToggleText(); }
    });
    if(qCancel)qCancel.addEventListener('click',function(){ aiClearQuote(); });

    // Draft persistence
    if(aiChatInput)aiChatInput.addEventListener('input',aiSaveDraft);

    // Message copy buttons + code block copy (event delegation)
    if(aiChatLog){
      aiChatLog.addEventListener('click',function(e){
        var codeBtn=e.target.closest('.ai-code-copy');
        if(codeBtn){ e.preventDefault(); aiCopyCodeBlock(codeBtn); return; }
        var copyBtn=e.target.closest('.ai-msg-copy');
        if(copyBtn){ e.preventDefault(); aiCopyMessage(copyBtn.closest('.ai-msg-item'),'plain'); return; }
        var moreBtn=e.target.closest('.ai-msg-more');
        if(moreBtn){ e.preventDefault(); aiOpenCopyMenu(moreBtn); return; }
      });
      aiChatLog.addEventListener('scroll',function(){
        aiHideSelToolbar();
        aiCloseCopyMenu();
      },{passive:true});
    }

    // Copy format menu
    if(aiCopyMenu){
      aiCopyMenu.addEventListener('click',function(e){
        var item=e.target.closest('.ai-copy-menu-item');
        if(!item)return;
        var fmt=item.getAttribute('data-copy-fmt')||'plain';
        var target=aiCopyMenuTarget;
        aiCloseCopyMenu();
        aiCopyMessage(target,fmt);
      });
    }

    // Selection quick toolbar
    if(aiSelToolbar){
      aiSelToolbar.addEventListener('mousedown',function(e){ e.preventDefault(); });
      aiSelToolbar.addEventListener('click',function(e){
        var btn=e.target.closest('.ai-sel-btn');
        if(!btn)return;
        var act=btn.getAttribute('data-sel-action');
        var txt=aiSelText;
        if(!txt)return;
        if(act==='copy'){
          aiCopyPlain(txt).then(function(ok){
            var sp=btn.querySelector('span');
            if(ok){
              btn.classList.add('copied');
              if(sp)sp.textContent=lang==='zh'?'已复制':'Copied';
              setTimeout(function(){
                btn.classList.remove('copied');
                if(sp)sp.textContent=lang==='zh'?'复制':'Copy';
              },1500);
              setTimeout(aiHideSelToolbar,700);
            }else{
              aiSetStatus(lang==='zh'?'复制失败，请使用 Ctrl+C 手动复制':'Copy failed — use Ctrl+C instead.');
              aiHideSelToolbar();
            }
          });
        }else if(act==='quote'){
          aiAddQuote(txt);
          aiHideSelToolbar();
          aiClearSelection();
        }else if(act==='ask'){
          aiAddQuote(txt);
          aiHideSelToolbar();
          aiClearSelection();
          if(aiChatInput)setTimeout(function(){ aiChatInput.focus(); },30);
        }
      });
    }

    document.addEventListener('mouseup',function(e){
      if(aiSelToolbar&&aiSelToolbar.contains(e.target))return;
      setTimeout(aiMaybeShowSelToolbar,10);
    });
    document.addEventListener('touchend',function(e){
      if(aiSelToolbar&&aiSelToolbar.contains(e.target))return;
      setTimeout(aiMaybeShowSelToolbar,140);
    },{passive:true});
    document.addEventListener('selectionchange',function(){
      if(aiSelTimer)clearTimeout(aiSelTimer);
      aiSelTimer=setTimeout(function(){
        aiSelTimer=null;
        if(!aiGetSelectionInfo())aiHideSelToolbar();
      },180);
    });
    document.addEventListener('mousedown',function(e){
      var t=e.target;
      if(t&&t.closest&&(t.closest('#aiCopyMenu')||t.closest('.ai-msg-more')||t.closest('#aiSelToolbar')))return;
      aiCloseCopyMenu();
      if(aiSelToolbar&&!aiSelToolbar.hidden){
        setTimeout(function(){ if(!aiGetSelectionInfo())aiHideSelToolbar(); },0);
      }
    });
    document.addEventListener('keydown',function(e){
      if(e.key==='Escape'){
        var hadMenu=aiCopyMenu&&!aiCopyMenu.hidden;
        var hadSel=aiSelToolbar&&!aiSelToolbar.hidden;
        if(hadMenu)aiCloseCopyMenu();
        if(hadSel){ aiHideSelToolbar(); aiClearSelection(); }
        if(hadMenu||hadSel){ e.stopPropagation(); }
      }
    },true);
    window.addEventListener('resize',function(){
      if(aiWinDrag)return;
      if(aiWinRaf){ cancelAnimationFrame(aiWinRaf); }
      aiWinRaf=requestAnimationFrame(function(){
        aiWinRaf=0;
        aiWinOnViewportResize();
      });
    });
    window.addEventListener('orientationchange',function(){ setTimeout(aiWinOnViewportResize,260); });

    // Keep the title bar on one horizontal line when the window itself is narrow
    if(window.ResizeObserver&&aiDock){
      var aiHeadRO=new ResizeObserver(function(){
        var w=aiDock.clientWidth||0;
        aiDock.classList.toggle('ai-head-narrow',w>0&&w<350);
        aiDock.classList.toggle('ai-head-mini',w>0&&w<310);
      });
      aiHeadRO.observe(aiDock);
    }

    // Reopen last session state when the workspace is already unlocked
    if(aiWinState.open&&!aiWinState.minimized&&isWsUnlocked()){
      aiOpenDock();
    }
  }
  var aiWinRaf=0;
  aiWinInit();

  if(aiFab){
    aiFab.addEventListener('click',function(){
      if(aiDockOpen)aiCloseDock(); else aiOpenDock();
    });
  }
  if(aiDockClose){
    aiDockClose.addEventListener('click',aiCloseDock);
  }
  if(aiUndoBtn){
    aiUndoBtn.addEventListener('click',function(){
      var result=aiRunTool('undo_report_change','{}');
      if(result&&result.ok){
        aiAddActionLine('已撤销，还可撤销 '+result.remaining+' 次');
      }else{
        aiAddActionLine('没有可撤销的操作');
      }
    });
  }
  if(wsMemoryClear){
    wsMemoryClear.addEventListener('click',function(){ aiClearAllMemories(wsMemoryList); });
  }
  if(wsChatClear){
    wsChatClear.addEventListener('click',function(){
      wsChatClear.disabled=true;
      aiClearChat(function(ok){
        wsChatClear.disabled=false;
        if(!wsChatHint)return;
        wsChatHint.textContent=ok
          ? (lang==='zh'?'对话记录已清空。':'Conversation cleared.')
          : (lang==='zh'?'清空失败：请先解锁工作台或稍后重试。':'Could not clear. Unlock the workspace or try again.');
      });
    });
  }
  if(vmiKeySave){
    vmiKeySave.addEventListener('click',vmiSaveKey);
  }
  if(vmiKeyClear){
    vmiKeyClear.addEventListener('click',vmiClearKey);
  }
  if(vmiKeyInput){
    vmiKeyInput.addEventListener('keydown',function(e){
      if(e.key==='Enter'&&!e.isComposing){ e.preventDefault(); vmiSaveKey(); }
    });
  }
  if(vmiVoiceSave){
    vmiVoiceSave.addEventListener('click',vmiSaveVoice);
  }
  if(vmiVoiceClear){
    vmiVoiceClear.addEventListener('click',vmiClearVoice);
  }
  if(vmiVoiceSecretKey){
    vmiVoiceSecretKey.addEventListener('keydown',function(e){
      if(e.key==='Enter'&&!e.isComposing){ e.preventDefault(); vmiSaveVoice(); }
    });
  }
  if(vmiVoiceSecretId){
    vmiVoiceSecretId.addEventListener('keydown',function(e){
      if(e.key==='Enter'&&!e.isComposing){ e.preventDefault(); vmiSaveVoice(); }
    });
  }
  if(vmiVoiceAuto){
    vmiVoiceAuto.addEventListener('change',function(){
      aiVoiceAuto=!!vmiVoiceAuto.checked;
      if(aiVoiceAuto)aiUnlockAudio();
      try{ localStorage.setItem(AI_VOICE_AUTO_KEY,aiVoiceAuto?'1':'0'); }catch(e){}
    });
  }
  if(vmiVoiceRegion){
    vmiVoiceRegion.addEventListener('keydown',function(e){
      if(e.key==='Enter'&&!e.isComposing){ e.preventDefault(); vmiSaveVoice(); }
    });
  }
  if(aiDockUnlock){
    aiDockUnlock.addEventListener('click',function(){
      aiCloseDock();
      switchView('workspace');
      if(window.location.hash!=='#workspace')window.location.hash='#workspace';
    });
  }
  document.addEventListener('keydown',function(e){
    if(e.key==='Escape'&&aiDockOpen)aiCloseDock();
  });

  if(aiChatSendBtn){
    aiChatSendBtn.addEventListener('click',aiSend);
  }
  if(aiStopBtn){
    aiStopBtn.addEventListener('click',aiCancelActiveTurn);
  }
  window.addEventListener('pagehide',function(){
    aiPageIsUnloading=true;
    if(aiActiveTurnCancel){
      aiLogEvent('warn',{errorType:'page_hide_cancel',errorMessage:'page hidden during active reply'});
      aiCancelActiveTurn();
    }
    // Flush the latest transcript immediately (keepalive) so already generated
    // partial content survives navigation/reload even if the debounce timer was pending.
    try{ aiPersistChatNow(); }catch(e){}
  });
  window.addEventListener('pageshow',function(){
    aiPageIsUnloading=false;
  });
  document.addEventListener('visibilitychange',function(){
    // Tab switching / minimizing must NOT interrupt an active stream, but if
    // timers were throttled while hidden and the reply stalled, fail it over
    // to the normal timeout/retry path once the page is visible again.
    if(document.visibilityState==='visible'&&aiActiveRequest&&aiActiveRequest.flags&&!aiActiveRequest.flags.canceled&&!aiActiveRequest.flags.timedOut){
      var idle=Date.now()-(aiActiveRequest.flags.lastActivity||aiActiveRequest.startedAt||Date.now());
      if(idle>aiGetTimeoutMs()){
        aiLogEvent('warn',{requestId:aiActiveRequest.requestId,errorType:'background_stall',errorMessage:'idle timeout after resume'});
        aiActiveRequest.flags.timedOut=true;
        try{ aiActiveRequest.controller.abort(); }catch(e){}
      }
    }
  });
  if(aiChatInput){
    aiChatInput.addEventListener('input',function(){
      aiChatInput.style.height='auto';
      aiChatInput.style.height=Math.min(aiChatInput.scrollHeight,140)+'px';
    });
    aiChatInput.addEventListener('keydown',function(e){
      if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){
        e.preventDefault();
        aiSend();
      }
    });
  }

  collabCards.forEach(function(card){
    card.addEventListener('click',function(){
      var target=card.getAttribute('data-collab-target');
      if(currentView!=='collab'){
        switchView('collab');
        setTimeout(function(){showSubPage(target);},460);
      }else{
        showSubPage(target);
      }
    });
  });

  wsBackBtns.forEach(function(btn){
    btn.addEventListener('click',function(){
      showCollabHub();
    });
  });

  /* ---------- Ring Animation Engine ---------- */
  // C = 2 * PI * r
  var RING_R_LARGE = 42; // circumference = 2 * PI * 42 ≈ 264
  var RING_R_SMALL = 32; // circumference = 2 * PI * 32 ≈ 201
  var CIRC_LARGE = 2 * Math.PI * RING_R_LARGE; // ~264
  var CIRC_SMALL = 2 * Math.PI * RING_R_SMALL; // ~201

  function calcOffset(val, target, circ){
    var pct = Math.min(val / target, 1);
    return circ * (1 - pct);
  }

  function getRingCircumference(ring){
    var r = parseFloat(ring.getAttribute('r'));
    if(!r || isNaN(r)){
      // Fallback: detect by class
      if(ring.classList.contains('sr-ring-shoot') || ring.classList.contains('sr-ring-edit')){
        r = RING_R_SMALL;
      }else{
        r = RING_R_LARGE;
      }
    }
    return 2 * Math.PI * r;
  }

  function animateRingsInContainer(container){
    if(!container)return;
    // All ring types - dynamically calculate circumference from r attribute
    var allRings = container.querySelectorAll('.ring-shoot, .ring-edit, .ring-rate, .sr-ring-shoot, .sr-ring-edit');
    allRings.forEach(function(ring){
      var val = parseFloat(ring.getAttribute('data-val'))||0;
      var target = parseFloat(ring.getAttribute('data-target'))||1;
      if(target===0)target=1;
      var circ = getRingCircumference(ring);
      ring.style.strokeDasharray = circ;
      ring.style.strokeDashoffset = circ; // start at 0%
      requestAnimationFrame(function(){
        setTimeout(function(){
          ring.style.strokeDashoffset = calcOffset(val, target, circ);
        },100);
      });
    });
  }

  // Observe report sections for ring animation
  var reportObserver;
  if('IntersectionObserver' in window){
    reportObserver = new IntersectionObserver(function(entries){
      entries.forEach(function(entry){
        if(entry.isIntersecting){
          animateRingsInContainer(entry.target);
          reportObserver.unobserve(entry.target);
        }
      });
    },{threshold:0.15});
    document.querySelectorAll('.report-section, .unified-report-wrap').forEach(function(el){
      reportObserver.observe(el);
    });
  }

  /* ---------- Screenshot Export ---------- */
  var screenshotBtns = document.querySelectorAll('.screenshot-btn');

  function getReportTitle(reportId){
    if(reportId === 'unified-report-wrap'){
      return lang==='zh' ? '统一日报整合' : 'Unified Daily Report';
    }
    if(reportId.indexOf('leap') > -1){
      return lang==='zh' ? '零跑汽车 · 日报' : 'Leapmotor · Daily Report';
    }
    if(reportId.indexOf('zxzb') > -1){
      return lang==='zh' ? '中鑫之宝 · 日报' : 'Zhongxin Zhibao · Daily Report';
    }
    if(reportId.indexOf('ip') > -1){
      return lang==='zh' ? '人设IP账号 · 日报' : 'Personal IP · Daily Report';
    }
    return lang==='zh' ? '日报' : 'Daily Report';
  }

  function getReportBrand(reportId){
    if(reportId === 'unified-report-wrap') return 'all';
    if(reportId.indexOf('leap') > -1) return 'leapmotor';
    if(reportId.indexOf('zxzb') > -1) return 'zxzb';
    if(reportId.indexOf('ip') > -1) return 'ip';
    return 'report';
  }

  function formatDate(date){
    var y = date.getFullYear();
    var m = String(date.getMonth()+1).padStart(2,'0');
    var d = String(date.getDate()).padStart(2,'0');
    var weekdays = lang==='zh'
      ? ['周日','周一','周二','周三','周四','周五','周六']
      : ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    return {
      full: y + '-' + m + '-' + d,
      weekday: weekdays[date.getDay()],
      year: y,
      month: m,
      day: d
    };
  }

  function buildScreenshotContainer(target, reportId){
    var dateInfo = formatDate(new Date());
    var title = getReportTitle(reportId);
    var isDark = html.getAttribute('data-theme') === 'dark';

    var container = document.createElement('div');
    container.className = 'ss-container';
    container.style.cssText = [
      'width: 900px',
      'padding: 0',
      'font-family: inherit',
      'position: relative',
      'overflow: hidden'
    ].join(';');

    var isUnified = reportId === 'unified-report-wrap';

    // Header
    if(!isUnified){
      var header = document.createElement('div');
      header.className = 'ss-header';
      header.style.cssText = [
        'display: flex',
        'justify-content: space-between',
        'align-items: center',
        'padding: 28px 36px',
        'background: ' + (isDark ? 'linear-gradient(135deg, #1C1C1E 0%, #2C2C2E 100%)' : 'linear-gradient(135deg, #FFFFFF 0%, #F2F2F7 100%)'),
        'border-bottom: 1px solid ' + (isDark ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.06)'),
        'position: relative',
        'overflow: hidden'
      ].join(';');

    // Decorative blob
    var blob = document.createElement('div');
    blob.style.cssText = [
      'position: absolute',
      'top: -60px',
      'right: -60px',
      'width: 180px',
      'height: 180px',
      'border-radius: 50%',
      'background: radial-gradient(circle, ' + (isDark ? 'rgba(255,255,255,.04)' : 'rgba(0,0,0,.03)') + ' 0%, transparent 70%)',
      'pointer-events: none'
    ].join(';');
    header.appendChild(blob);

    // Left: Logo + Title
    var headerLeft = document.createElement('div');
    headerLeft.style.cssText = [
      'display: flex',
      'align-items: center',
      'gap: 16px',
      'position: relative',
      'z-index: 1'
    ].join(';');

    var logo = document.createElement('div');
    logo.style.cssText = [
      'width: 44px',
      'height: 44px',
      'border-radius: 12px',
      'background: linear-gradient(135deg, #FF9F0A 0%, #FF6B00 100%)',
      'display: flex',
      'align-items: center',
      'justify-content: center',
      'color: #fff',
      'font-weight: 800',
      'font-size: 1.1rem',
      'letter-spacing: -0.02em',
      'box-shadow: 0 4px 14px rgba(255,159,10,.3)'
    ].join(';');
    logo.textContent = 'V';

    var titleWrap = document.createElement('div');
    var titleEl = document.createElement('div');
    titleEl.style.cssText = [
      'font-size: 1.25rem',
      'font-weight: 800',
      'letter-spacing: -0.02em',
      'color: ' + (isDark ? '#F2F2F7' : '#1C1C1E'),
      'line-height: 1.2'
    ].join(';');
    titleEl.textContent = title;

    var subtitleEl = document.createElement('div');
    subtitleEl.style.cssText = [
      'font-size: .78rem',
      'color: ' + (isDark ? 'rgba(235,235,245,.5)' : 'rgba(60,60,67,.5)'),
      'margin-top: 4px'
    ].join(';');
    subtitleEl.textContent = lang==='zh' ? '微影 V-ing · 影视创作工作室' : 'V-ing · Film & Video Studio';

    titleWrap.appendChild(titleEl);
    titleWrap.appendChild(subtitleEl);
    headerLeft.appendChild(logo);
    headerLeft.appendChild(titleWrap);

    // Right: Date
    var headerRight = document.createElement('div');
    headerRight.style.cssText = [
      'text-align: right',
      'position: relative',
      'z-index: 1'
    ].join(';');

    var dateMain = document.createElement('div');
    dateMain.style.cssText = [
      'font-size: 1.1rem',
      'font-weight: 700',
      'color: ' + (isDark ? '#F2F2F7' : '#1C1C1E'),
      'letter-spacing: -0.01em'
    ].join(';');
    dateMain.textContent = dateInfo.full;

    var dateWeekday = document.createElement('div');
    dateWeekday.style.cssText = [
      'font-size: .78rem',
      'color: ' + (isDark ? 'rgba(235,235,245,.5)' : 'rgba(60,60,67,.5)'),
      'margin-top: 2px'
    ].join(';');
    dateWeekday.textContent = dateInfo.weekday;

    headerRight.appendChild(dateMain);
    headerRight.appendChild(dateWeekday);

    header.appendChild(headerLeft);
    header.appendChild(headerRight);
    container.appendChild(header);
    } // end of !isUnified header block

    // Content area
    var contentWrap = document.createElement('div');
    contentWrap.className = 'ss-content';
    var contentPadding = isUnified ? 'padding: 0' : 'padding: 28px 36px 36px';
    contentWrap.style.cssText = [
      contentPadding,
      'background: ' + (isDark ? '#000000' : '#F2F2F7'),
      'position: relative'
    ].join(';');

    // Clone the target content
    var cloned = target.cloneNode(true);

    // Remove screenshot buttons from cloned content
    var ssBtns = cloned.querySelectorAll('.screenshot-btn, .edit-toggle-btn, .ws-panel-toolbar-right');
    ssBtns.forEach(function(b){ b.remove(); });

    // Sync ring dashoffset values from live DOM to cloned DOM
    // This ensures the animated progress state is preserved in the screenshot
    var liveRings = target.querySelectorAll('circle[class*="ring"]');
    var clonedRings = cloned.querySelectorAll('circle[class*="ring"]');
    if(liveRings.length === clonedRings.length){
      for(var i=0; i<liveRings.length; i++){
        var liveOffset = liveRings[i].style.strokeDashoffset;
        var liveDasharray = liveRings[i].style.strokeDasharray;
        if(liveOffset) clonedRings[i].style.strokeDashoffset = liveOffset;
        if(liveDasharray) clonedRings[i].style.strokeDasharray = liveDasharray;
      }
    }

    // Sync progress bar widths (all types)
    function syncBarWidths(liveParent, clonedParent, selector){
      var liveBars = liveParent.querySelectorAll(selector);
      var clonedBars = clonedParent.querySelectorAll(selector);
      if(liveBars.length === clonedBars.length && liveBars.length > 0){
        for(var j=0; j<liveBars.length; j++){
          var liveWidth = liveBars[j].style.width;
          if(liveWidth) clonedBars[j].style.width = liveWidth;
        }
      }
    }
    syncBarWidths(target, cloned, '.sr-bar span');
    syncBarWidths(target, cloned, '.bps-bar span');
    syncBarWidths(target, cloned, '.ts-bar span');

    // For individual report sections, remove the report-head button area
    // and keep just the title info merged into the content
    if(cloned.classList.contains('report-section')){
      var reportHead = cloned.querySelector('.report-head');
      if(reportHead){
        // Remove the button column if it exists
        var btnInHead = reportHead.querySelector('.screenshot-btn');
        if(btnInHead) btnInHead.remove();
        // Add extra spacing below report head since we removed button
        reportHead.style.marginBottom = '20px';
      }
      cloned.style.cssText = [
        'padding: 0',
        'border-radius: 0',
        'background: transparent',
        'border: none'
      ].join(';');
    }else{
      // Unified report
      cloned.style.cssText = [
        'padding: 0',
        'border-radius: 0',
        'background: transparent',
        'border: none',
        'backdrop-filter: none',
        '-webkit-backdrop-filter: none'
      ].join(';');
    }

    contentWrap.appendChild(cloned);

    // Footer
    var footer = document.createElement('div');
    footer.className = 'ss-footer';
    footer.style.cssText = [
      'display: flex',
      'justify-content: space-between',
      'align-items: center',
      'padding: 16px 36px',
      'background: ' + (isDark ? '#1C1C1E' : '#FFFFFF'),
      'border-top: 1px solid ' + (isDark ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.06)'),
      'font-size: .72rem'
    ].join(';');

    var footerLeft = document.createElement('div');
    footerLeft.style.color = isDark ? 'rgba(235,235,245,.4)' : 'rgba(60,60,67,.4)';
    footerLeft.textContent = lang==='zh' ? '© 微影 V-ing 影视创作工作室' : '© V-ing Film & Video Studio';

    var footerRight = document.createElement('div');
    footerRight.style.color = isDark ? 'rgba(235,235,245,.4)' : 'rgba(60,60,67,.4)';
    footerRight.textContent = lang==='zh' ? '数据更新于 ' + dateInfo.full + ' ' + dateInfo.weekday : 'Updated ' + dateInfo.full + ' ' + dateInfo.weekday;

    footer.appendChild(footerLeft);
    footer.appendChild(footerRight);
    container.appendChild(footer);

    // Add compact styles via inline style tag
    var styleTag = document.createElement('style');
    var borderColor = isDark ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.06)';
    styleTag.textContent = [
      // Unified summary (total stats row)
      '.ss-container .unified-summary{padding:24px;margin-bottom:24px;border-radius:16px}',
      '.ss-container .total-stats-row{gap:24px;justify-content:center}',
      '.ss-container .ts-item{flex:1;text-align:center;max-width:160px}',
      '.ss-container .ts-num{font-size:1.5rem;font-weight:800;letter-spacing:-.03em;margin-bottom:4px}',
      '.ss-container .ts-label{font-size:.7rem;color:' + (isDark ? 'rgba(235,235,245,.3)' : 'rgba(60,60,67,.3)') + ';margin-bottom:8px}',
      '.ss-container .ts-bar{height:4px;border-radius:2px;background:' + (isDark ? '#2C2C2E' : '#F2F2F7') + ';overflow:hidden}',
      '.ss-container .ts-bar span{display:block;height:100%;border-radius:2px;background:#FF9F0A}',
      '.ss-container .ts-green span{background:#34C759}',
      '.ss-container .ts-gray span{background:' + (isDark ? '#98989D' : '#48484A') + '}',
      // Brand sections
      '.ss-container .unified-brand-section{margin-bottom:24px}',
      '.ss-container .unified-brand-head{margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid ' + borderColor + '}',
      '.ss-container .unified-brand-head h3{font-size:1rem;font-weight:700;margin:0}',
      '.ss-container .unified-brand-sub{font-size:.72rem;color:' + (isDark ? 'rgba(235,235,245,.3)' : 'rgba(60,60,67,.3)') + '}',
      // Brand progress summary
      '.ss-container .brand-progress-summary{display:flex;flex-direction:column;gap:10px;margin-bottom:20px;padding:16px 20px;border-radius:12px;border:1px solid ' + borderColor + '}',
      '.ss-container .bps-row{display:flex;align-items:center;gap:12px}',
      '.ss-container .bps-label{width:32px;font-size:.78rem;color:' + (isDark ? 'rgba(235,235,245,.6)' : 'rgba(60,60,67,.6)') + ';flex-shrink:0}',
      '.ss-container .bps-bar{flex:1;height:6px;border-radius:3px;background:' + (isDark ? '#2C2C2E' : '#F2F2F7') + ';overflow:hidden}',
      '.ss-container .bps-bar span{display:block;height:100%;border-radius:3px;background:#FF9F0A}',
      '.ss-container .bps-green span{background:#34C759}',
      '.ss-container .bps-num{width:36px;text-align:right;font-size:.82rem;font-weight:700;flex-shrink:0}',
      // Individual report sections
      '.ss-container .report-section{padding:0 !important}',
      '.ss-container .report-head{margin-bottom:20px !important;padding-bottom:16px;border-bottom:1px solid ' + borderColor + '}',
      '.ss-container .report-head h3{font-size:1.15rem !important}',
      '.ss-container .report-head .report-sub{font-size:.8rem !important}',
      // Streamer cards
      '.ss-container .streamer-card{padding:14px 16px;border-radius:12px;gap:8px}',
      '.ss-container .streamer-info h4{font-size:.9rem;font-weight:700;margin:0}',
      '.ss-container .streamer-progress{gap:6px}',
      '.ss-container .sr-bar-row{font-size:.75rem;display:flex;align-items:center;gap:8px;color:' + (isDark ? 'rgba(235,235,245,.6)' : 'rgba(60,60,67,.6)') + '}',
      '.ss-container .sr-bar-row span:first-child{width:36px;text-align:right;flex-shrink:0;font-size:.7rem}',
      '.ss-container .sr-bar{flex:1;height:5px;background:' + (isDark ? '#2C2C2E' : '#F2F2F7') + ';border-radius:3px;overflow:hidden}',
      '.ss-container .sr-bar span{display:block;height:100%;border-radius:3px}',
      '.ss-container .sr-bar-row:nth-child(1) .sr-bar span{background:#FF9F0A}',
      '.ss-container .sr-bar-row:nth-child(2) .sr-bar span{background:#34C759}',
      '.ss-container .sr-pct{font-size:.72rem;font-weight:700;color:' + (isDark ? 'rgba(235,235,245,.6)' : 'rgba(60,60,67,.6)') + ';width:36px;flex-shrink:0;text-align:right}'
    ].join(' ');
    container.appendChild(styleTag);

    return container;
  }

  function takeScreenshot(reportId, btn){
    var target = document.getElementById(reportId);
    if(!target){
      console.warn('Report section not found:', reportId);
      return;
    }
    if(typeof html2canvas === 'undefined'){
      alert('截图库未加载，请检查网络连接后重试');
      return;
    }
    if(btn){
      btn.classList.add('shooting');
      var origText = btn.textContent;
      btn.textContent = lang==='zh'?'截图生成中...':'Generating...';
    }

    var isDark = html.getAttribute('data-theme') === 'dark';
    var bgColor = isDark ? '#000000' : '#F2F2F7';

    // Temporarily hide buttons and other elements we don't want in the screenshot
    var hiddenEls = [];
    var btnsToHide = target.querySelectorAll('.screenshot-btn, .edit-toggle-btn, .ws-panel-toolbar-right');
    btnsToHide.forEach(function(el){
      hiddenEls.push({el: el, orig: el.style.display});
      el.style.display = 'none';
    });

    // For unified report, also hide the toolbar buttons area but keep the title
    var toolbarRight = target.querySelector('.unified-toolbar-right');
    if(toolbarRight){
      hiddenEls.push({el: toolbarRight, orig: toolbarRight.style.display});
      toolbarRight.style.display = 'none';
    }

    html2canvas(target, {
      backgroundColor: bgColor,
      scale: 2,
      useCORS: true,
      logging: false,
      windowWidth: 900,
      allowTaint: true,
      foreignObjectRendering: false
    }).then(function(canvas){
      // Restore hidden elements
      hiddenEls.forEach(function(item){
        item.el.style.display = item.orig;
      });

      // Download
      var link = document.createElement('a');
      var brand = getReportBrand(reportId);
      var dateInfo = formatDate(new Date());
      link.download = 'V-ing_' + brand + '_report_' + dateInfo.full + '.png';
      link.href = canvas.toDataURL('image/png');
      link.click();

      if(btn){
        btn.classList.remove('shooting');
        applyLang();
      }
    }).catch(function(err){
      console.error('Screenshot error:', err);
      // Restore on error too
      hiddenEls.forEach(function(item){
        item.el.style.display = item.orig;
      });
      if(btn){
        btn.classList.remove('shooting');
        applyLang();
      }
      alert(lang==='zh'?'截图生成失败，请重试':'Screenshot failed, please try again');
    });
  }

  screenshotBtns.forEach(function(btn){
    btn.addEventListener('click', function(){
      var reportId = btn.getAttribute('data-report');
      takeScreenshot(reportId, btn);
    });
  });

  /* ---------- Resume → PDF（直接下载，无浏览器页眉页脚） ---------- */
  function downloadResumePDF(){
    var panel = document.getElementById('wsResumePanel');
    if(!panel) return;

    var cssLink = document.querySelector('link[href*="css/style.css"]');
    var cssHref = cssLink ? cssLink.href : (location.origin + location.pathname.replace(/[^/]*$/, '') + 'css/style.css');
    var fontHref = 'https://fonts.googleapis.com/css2?family=ZCOOL+XiaoWei&family=JetBrains+Mono:wght@300;400;500&family=Noto+Sans+SC:wght@300;400;500;700&display=swap';
    var title = lang === 'zh' ? '林威-Vikyi-简历' : 'Vikyi-L-Resume';

    var w = window.open('', '_blank');
    if(!w){
      alert(lang==='zh' ? '请允许弹出窗口后再试' : 'Please allow pop-ups and try again');
      return;
    }

    // 独立打印页：只放简历 + 浅色纸面样式；@page margin:0 可让浏览器不打印页眉页脚
    var doc = '<!DOCTYPE html><html lang="zh-CN" data-theme="light"><head><meta charset="UTF-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>' + title + '</title>'
      + '<link rel="preconnect" href="https://fonts.googleapis.com">'
      + '<link rel="stylesheet" href="' + fontHref + '" media="print" onload="this.media=\'all\'">'
      + '<link rel="stylesheet" href="' + cssHref + '">'
      + '</head><body class="resume-print">' + panel.outerHTML + '</body></html>';

    w.document.open();
    w.document.write(doc);
    w.document.close();

    var printed = false;
    function fire(){
      if(printed) return;
      printed = true;
      try{ w.focus(); w.print(); }catch(e){
        console.warn('print failed:', e);
        alert(lang==='zh' ? '当前浏览器不支持直接打印，请在新窗口里选择「打印 → 另存为 PDF」' : 'Printing is not supported here. In the new window choose Print → Save as PDF.');
      }
    }
    // 等字体加载完再唤起打印，保证衬线字体与金色描边完整
    function afterFonts(){
      try{
        if(w.document.fonts && w.document.fonts.ready){
          w.document.fonts.ready.then(function(){ setTimeout(fire, 80); });
        }
      }catch(e){}
    }
    w.addEventListener('load', function(){ afterFonts(); setTimeout(fire, 1500); });
    setTimeout(fire, 2200);
  }

  var resumeDownloadBtn = document.getElementById('resumeDownloadBtn');
  if(resumeDownloadBtn){
    resumeDownloadBtn.addEventListener('click', downloadResumePDF);
  }

  /* ---------- Edit Mode for Unified Report ---------- */
  var editToggleBtn = document.getElementById('editToggleBtn');
  var unifiedPanel = document.getElementById('ws-panel-unified');
  var editModeActive = false;
  var STORAGE_KEY = 'ving-unified-report-data';

  // Load saved data from localStorage (fallback only)
  function loadReportData(){
    try{
      var saved = localStorage.getItem(STORAGE_KEY);
      return saved ? JSON.parse(saved) : {};
    }catch(e){
      return {};
    }
  }

  // Save data to localStorage + cloud（写入当前选中的日报月份）
  function saveReportData(data){
    try{
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    }catch(e){
      console.warn('Failed to save report data locally:', e);
    }
    if(window.__vingData){
      if(data && typeof data === 'object')streamerData = data;
      if(typeof aiCommitSelectedMonth==='function')aiCommitSelectedMonth(true);
      else if(typeof ghSave === 'function')ghSave(window.__vingData);
    }
  }

  /* ---- Streamer Real-time Sync to Cloud ---- */
  // Debounced save: wait 800ms after last edit to avoid spamming the API
  var _streamerSaveTimer = null;
  function saveStreamersToGitHub(){
    if(_streamerSaveTimer) clearTimeout(_streamerSaveTimer);
    _streamerSaveTimer = setTimeout(function(){
      if(window.__vingData){
        if(typeof aiCommitSelectedMonth==='function')aiCommitSelectedMonth(true);
        else if(typeof ghSave === 'function')ghSave(window.__vingData);
      }
      try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(streamerData)); }catch(e){}
    }, 800);
  }

  // Build streamer data model from DOM
  function initStreamerData(){
    var data = loadReportData();
    var cards = unifiedPanel ? unifiedPanel.querySelectorAll('.unified-brand-section .streamer-card') : [];
    cards.forEach(function(card, idx){
      var nameEl = card.querySelector('h4');
      if(!nameEl) return;
      var name = nameEl.textContent.trim();
      var pcts = card.querySelectorAll('.sr-pct');
      var key = 'streamer_' + idx;
      if(!data[key]){
        data[key] = {
          name: name,
          shoot: parseInt(pcts[0] ? pcts[0].textContent : '0', 10),
          edit: parseInt(pcts[1] ? pcts[1].textContent : '0', 10)
        };
      }
      // Tag the number elements with data attributes
      if(pcts[0]){
        pcts[0].setAttribute('data-streamer', key);
        pcts[0].setAttribute('data-field', 'shoot');
      }
      if(pcts[1]){
        pcts[1].setAttribute('data-streamer', key);
        pcts[1].setAttribute('data-field', 'edit');
      }
      // Tag progress bars
      var bars = card.querySelectorAll('.sr-bar');
      if(bars[0]){
        bars[0].setAttribute('data-streamer', key);
        bars[0].setAttribute('data-field', 'shoot');
      }
      if(bars[1]){
        bars[1].setAttribute('data-streamer', key);
        bars[1].setAttribute('data-field', 'edit');
      }
    });
    return data;
  }

  /* ---- Sub-page (联动) Streamer Sync ---- */
  // Initialize sub-page streamer cards: match by name and add data attributes
  function initSubpageStreamers(){
    var leapSection = document.getElementById('report-leap');
    if(!leapSection) return;
    var leapCards = leapSection.querySelectorAll('.streamer-card');
    // Build name→key map from streamerData
    var nameToKey = {};
    Object.keys(streamerData).forEach(function(key){
      if(streamerData[key] && streamerData[key].name){
        nameToKey[streamerData[key].name] = key;
      }
    });
    leapCards.forEach(function(card){
      var nameEl = card.querySelector('h4');
      if(!nameEl) return;
      var name = nameEl.textContent.trim();
      var key = nameToKey[name];
      if(!key){
        // Fallback: try to find by index (first 4 streamers are 零跑)
        var idx = Array.prototype.indexOf.call(leapCards, card);
        key = 'streamer_' + idx;
      }
      var pcts = card.querySelectorAll('.sr-pct');
      if(pcts[0]){
        pcts[0].setAttribute('data-streamer', key);
        pcts[0].setAttribute('data-field', 'shoot');
      }
      if(pcts[1]){
        pcts[1].setAttribute('data-streamer', key);
        pcts[1].setAttribute('data-field', 'edit');
      }
      var bars = card.querySelectorAll('.sr-bar');
      if(bars[0]){
        bars[0].setAttribute('data-streamer', key);
        bars[0].setAttribute('data-field', 'shoot');
      }
      if(bars[1]){
        bars[1].setAttribute('data-streamer', key);
        bars[1].setAttribute('data-field', 'edit');
      }
    });
  }

  // Refresh sub-page streamer cards from data
  function refreshSubpageStreamers(data){
    var leapSection = document.getElementById('report-leap');
    if(!leapSection) return;
    var leapCards = leapSection.querySelectorAll('.streamer-card');
    var totalShoot = 0, totalEdit = 0;
    var cardCount = leapCards.length;
    var TARGET = 60; // 零跑 target per streamer

    leapCards.forEach(function(card){
      var pcts = card.querySelectorAll('.sr-pct');
      var key = pcts[0] ? pcts[0].getAttribute('data-streamer') : null;
      if(!key || !data[key]) return;
      var d = data[key];
      // Update name
      var nameEl = card.querySelector('.streamer-info h4');
      if(nameEl && d.name){
        nameEl.textContent = d.name;
      }
      // Update numbers
      if(pcts[0]) pcts[0].textContent = d.shoot;
      if(pcts[1]) pcts[1].textContent = d.edit;
      // Update progress bars
      var bars = card.querySelectorAll('.sr-bar span');
      if(bars[0]) bars[0].style.width = Math.round(d.shoot / TARGET * 100) + '%';
      if(bars[1]) bars[1].style.width = Math.round(d.edit / TARGET * 100) + '%';
      totalShoot += d.shoot;
      totalEdit += d.edit;
    });

    // Update brand progress summary
    var summary = leapSection.querySelector('.brand-progress-summary');
    if(summary){
      var bpsNums = summary.querySelectorAll('.bps-num');
      var bpsBars = summary.querySelectorAll('.bps-bar span');
      var totalTarget = TARGET * cardCount;
      if(bpsNums[0]) bpsNums[0].textContent = totalShoot;
      if(bpsNums[1]) bpsNums[1].textContent = totalEdit;
      if(bpsBars[0]) bpsBars[0].style.width = Math.round(totalShoot / totalTarget * 100) + '%';
      if(bpsBars[1]) bpsBars[1].style.width = Math.round(totalEdit / totalTarget * 100) + '%';
    }
  }

  // Expose globally for sync system
  window.__refreshSubpageStreamers = refreshSubpageStreamers;

  // Get brand section target for a streamer
  function getStreamerTarget(key, data, brandSection){
    var section = brandSection;
    // For 零跑: target 60, for 人设IP: target 20, for 中鑫之宝: use the streamer's own shoot value as max
    var brandHead = section.querySelector('.unified-brand-head h3');
    if(!brandHead) return 1;
    var brandText = brandHead.textContent.trim();
    if(brandText.indexOf('零跑') > -1) return 60;
    if(brandText.indexOf('人设') > -1 || brandText.indexOf('IP') > -1) return 20;
    if(brandText.indexOf('中鑫') > -1){
      // No fixed target, use current shoot value
      return Math.max(data[key] ? data[key].shoot : 1, 1);
    }
    return 1;
  }

  // Update a single streamer's visual elements
  function updateStreamerVisuals(key, data, brandSection){
    var card = null;
    var cards = brandSection.querySelectorAll('.streamer-card');
    cards.forEach(function(c){
      var pcts = c.querySelectorAll('.sr-pct');
      if(pcts[0] && pcts[0].getAttribute('data-streamer') === key){
        card = c;
      }
    });
    if(!card) return;

    var d = data[key];
    if(!d) return;
    var target = getStreamerTarget(key, data, brandSection);

    // Update name
    var nameEl = card.querySelector('.streamer-info h4');
    if(nameEl && d.name){
      nameEl.textContent = d.name;
    }

    // Update numbers (sr-pct now shows the actual count)
    var pcts = card.querySelectorAll('.sr-pct');
    if(pcts[0]) pcts[0].textContent = d.shoot;
    if(pcts[1]) pcts[1].textContent = d.edit;

    // Update progress bars (allow >100%)
    var bars = card.querySelectorAll('.sr-bar span');
    var shootPct = Math.round(d.shoot / target * 100);
    var editPct = Math.round(d.edit / target * 100);
    if(bars[0]) bars[0].style.width = shootPct + '%';
    if(bars[1]) bars[1].style.width = editPct + '%';
  }

  // Update brand section summary (progress bar version)
  function updateBrandSummary(brandSection, data){
    var brandHead = brandSection.querySelector('.unified-brand-head h3');
    if(!brandHead) return;
    var brandText = brandHead.textContent.trim();

    var cards = brandSection.querySelectorAll('.streamer-card');
    var totalShoot = 0, totalEdit = 0, totalTarget = 0;

    cards.forEach(function(c){
      var pcts = c.querySelectorAll('.sr-pct');
      var key = pcts[0] ? pcts[0].getAttribute('data-streamer') : null;
      if(key && data[key]){
        totalShoot += data[key].shoot;
        totalEdit += data[key].edit;
      }
    });

    // Determine brand target
    if(brandText.indexOf('零跑') > -1){
      totalTarget = 60 * cards.length;
    } else if(brandText.indexOf('人设') > -1 || brandText.indexOf('IP') > -1){
      totalTarget = 20;
    } else {
      totalTarget = Math.max(totalShoot, 1);
    }

    // Update brand-progress-summary bars and numbers
    var summary = brandSection.querySelector('.brand-progress-summary');
    if(summary){
      var bpsNums = summary.querySelectorAll('.bps-num');
      var bpsBars = summary.querySelectorAll('.bps-bar span');
      var shootPct = Math.round(totalShoot / totalTarget * 100);
      var editPct = Math.round(totalEdit / totalTarget * 100);
      if(bpsNums[0]) bpsNums[0].textContent = totalShoot;
      if(bpsNums[1]) bpsNums[1].textContent = totalEdit;
      if(bpsBars[0]) bpsBars[0].style.width = shootPct + '%';
      if(bpsBars[1]) bpsBars[1].style.width = editPct + '%';
    }
  }

  // Update grand total summary (progress bar version)
  function updateGrandTotal(data){
    var totalShoot = 0, totalEdit = 0;

    // 只统计日报里仍在展示的品牌：隐藏区块（如已下线的中鑫之宝）不进总数与目标
    var brandSections = unifiedPanel ? unifiedPanel.querySelectorAll('.unified-brand-section') : [];
    var grandTarget = 0;
    brandSections.forEach(function(section){
      if(section.hidden) return;
      var head = section.querySelector('.unified-brand-head h3');
      if(!head) return;
      var text = head.textContent.trim();
      var cards = section.querySelectorAll('.streamer-card');
      cards.forEach(function(c){
        var pcts = c.querySelectorAll('.sr-pct');
        var key = pcts[0] ? pcts[0].getAttribute('data-streamer') : null;
        if(key && data[key] && typeof data[key].shoot === 'number'){
          totalShoot += data[key].shoot;
          totalEdit += data[key].edit;
        }
      });
      if(text.indexOf('零跑') > -1){
        grandTarget += 60 * cards.length;
      } else if(text.indexOf('人设') > -1 || text.indexOf('IP') > -1){
        grandTarget += 20;
      } else {
        // 无固定目标的品牌：按实际拍摄数计算
        cards.forEach(function(c){
          var pcts = c.querySelectorAll('.sr-pct');
          var key = pcts[0] ? pcts[0].getAttribute('data-streamer') : null;
          if(key && data[key]) grandTarget += Math.max(data[key].shoot, 1);
        });
      }
    });

    // Update total-stats-row (ts-num and ts-bar)
    var summary = unifiedPanel ? unifiedPanel.querySelector('.unified-summary') : null;
    if(summary){
      var tsItems = summary.querySelectorAll('.ts-item');
      // Item 0: 拍摄总数
      if(tsItems[0]){
        var num0 = tsItems[0].querySelector('.ts-num');
        var bar0 = tsItems[0].querySelector('.ts-bar span');
        if(num0) num0.textContent = totalShoot;
        if(bar0) bar0.style.width = Math.round(totalShoot / grandTarget * 100) + '%';
      }
      // Item 1: 剪辑总数
      if(tsItems[1]){
        var num1 = tsItems[1].querySelector('.ts-num');
        var bar1 = tsItems[1].querySelector('.ts-bar span');
        if(num1) num1.textContent = totalEdit;
        if(bar1) bar1.style.width = Math.round(totalEdit / grandTarget * 100) + '%';
      }
    }
  }

  // Refresh all visuals from data
  function refreshAllVisuals(data){
    var brandSections = unifiedPanel ? unifiedPanel.querySelectorAll('.unified-brand-section') : [];
    brandSections.forEach(function(section){
      var cards = section.querySelectorAll('.streamer-card');
      cards.forEach(function(card){
        var pcts = card.querySelectorAll('.sr-pct');
        var key = pcts[0] ? pcts[0].getAttribute('data-streamer') : null;
        if(key && data[key]){
          updateStreamerVisuals(key, data, section);
        }
      });
      updateBrandSummary(section, data);
    });
    updateGrandTotal(data);
    // Sync sub-page (联动) streamer cards
    refreshSubpageStreamers(data);
  }

  // Initialize data and apply saved values
  var streamerData = {};
  if(unifiedPanel){
    try{
      // First load from localStorage for instant display
      streamerData = initStreamerData();
      // Initialize sub-page streamer cards with data attributes
      initSubpageStreamers();
      if(Object.keys(streamerData).length > 0){
        refreshAllVisuals(streamerData);
      }
    }catch(e){
      console.error('Edit mode init error:', e);
    }
  }

  // Load from GitHub for cross-device sync
  // tryUpdate() inside ghLoad() now applies data to UI immediately
  // This .then() only handles post-load tasks
  ghLoad().then(function(){
    console.log('[V-ing] Initial data load complete');
    // Start auto-refresh for cross-device sync
    startAutoRefresh();
  }).catch(function(err){
    console.warn('[V-ing] GitHub load failed, using local data:', err);
    setSyncStatus('offline');
    // Initialize empty __vingData for future saves
    window.__vingData = {
      streamers: streamerData,
      theme: html.getAttribute('data-theme'),
      lang: lang,
      kanbanTasks: { todo: [], wip: [], done: [] },
      lastUpdated: new Date().toISOString()
    };
    if(unifiedPanel){
      try{
        reportEnsureModel();
        reportRenderSelectedMonth();
      }catch(e){ console.error('[V-ing] report offline init error:', e); }
    }
    // Still start auto-refresh to recover when network is available
    startAutoRefresh();
  });

  // Toggle edit mode
  function toggleEditMode(){
    if(!editModeActive && typeof reportSelectedEditable==='function' && !reportSelectedEditable())return;
    editModeActive = !editModeActive;
    if(editModeActive){
      unifiedPanel.classList.add('edit-mode');
      if(editToggleBtn){
        editToggleBtn.textContent = lang === 'zh' ? '完成' : 'Done';
        editToggleBtn.classList.add('edit-active');
      }
    } else {
      unifiedPanel.classList.remove('edit-mode');
      if(editToggleBtn){
        editToggleBtn.textContent = lang === 'zh' ? '编辑模式' : 'Edit Mode';
        editToggleBtn.classList.remove('edit-active');
      }
      // Save data
      saveReportData(streamerData);

      // If there's pending new data from background refresh, apply it now
      if(_hasNewDataPending){
        _log('Edit mode exited — applying pending new data');
        _hasNewDataPending = false;
        // Do a fresh load to get latest data and apply it
        ghLoad({ background: true }).catch(function(){});
      }
    }
  }

  if(editToggleBtn){
    editToggleBtn.addEventListener('click', toggleEditMode);
  }

  /* ---------- Sub-page (联动) Edit Mode ---------- */
  var subpageEditBtn = document.getElementById('subpageEditBtn');
  var subpageEditMode = false;

  function toggleSubpageEditMode(){
    subpageEditMode = !subpageEditMode;
    var leapSection = document.getElementById('report-leap');
    if(!leapSection) return;
    if(subpageEditMode){
      leapSection.classList.add('edit-mode');
      if(subpageEditBtn){
        subpageEditBtn.textContent = (document.documentElement.getAttribute('data-lang') === 'en') ? 'Done' : '完成';
        subpageEditBtn.classList.add('edit-active');
      }
    } else {
      leapSection.classList.remove('edit-mode');
      if(subpageEditBtn){
        subpageEditBtn.textContent = (document.documentElement.getAttribute('data-lang') === 'en') ? 'Edit' : '编辑';
        subpageEditBtn.classList.remove('edit-active');
      }
      // Save data on exit
      saveStreamersToGitHub();

      // Apply pending new data if any
      if(_hasNewDataPending){
        _log('Subpage edit mode exited — applying pending new data');
        _hasNewDataPending = false;
        ghLoad({ background: true }).catch(function(){});
      }
    }
  }

  if(subpageEditBtn){
    subpageEditBtn.addEventListener('click', toggleSubpageEditMode);
  }

  // Click on sr-pct in sub-page to edit
  var leapSection = document.getElementById('report-leap');
  if(leapSection){
    leapSection.addEventListener('click', function(e){
      if(!subpageEditMode) return;
      var numEl = e.target.closest('.sr-pct');
      if(!numEl) return;
      if(numEl.tagName === 'INPUT') return;

      var key = numEl.getAttribute('data-streamer');
      var field = numEl.getAttribute('data-field');
      if(!key || !field) return;

      // Replace span with input
      var currentVal = numEl.textContent.trim();
      var input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.value = currentVal;
      input.className = 'sr-num-input';
      input.setAttribute('data-streamer', key);
      input.setAttribute('data-field', field);

      numEl.style.display = 'none';
      numEl.parentNode.insertBefore(input, numEl.nextSibling);
      input.focus();
      input.select();

      // Handle input blur
      function handleSubpageBlur(){
        var newVal = parseInt(input.value, 10);
        if(isNaN(newVal) || newVal < 0) newVal = 0;
        // Update data
        if(streamerData[key]){
          streamerData[key][field] = newVal;
        }
        // Restore span
        input.remove();
        numEl.style.display = '';
        // Refresh all visuals (unified panel + sub-page)
        refreshAllVisuals(streamerData);
        // Real-time save to GitHub (debounced)
        saveStreamersToGitHub();
      }

      input.addEventListener('blur', handleSubpageBlur);
      input.addEventListener('keydown', function(ev){
        if(ev.key === 'Enter'){
          input.blur();
        }
        if(ev.key === 'Escape'){
          input.value = currentVal;
          input.blur();
        }
      });
    });
  }

  /* ================================================================
     零小跑智能体 (Ling Xiaopao Agent)
     - 存储在 data.lingxiaopaoAgent
     - 支持编辑提示词、保存为新版本、复制提示词、版本历史
     ================================================================ */
  var LINGXIAOPAO_DEFAULT_PROMPT = [
    '# 角色定义',
    '你是「零小跑」，微影(V-ing)为零跑汽车量身打造的AI内容创作智能体。你精通汽车短视频内容策划、分镜头脚本撰写、旁白文案创作与拍摄执行建议，是零跑品牌内容生产的得力助手。',
    '',
    '# 品牌背景',
    '零跑汽车是一家技术驱动的智能电动汽车公司，坚持核心技术全域自研。品牌主张"全域自研"，强调技术、智能、驾控的硬核实力，同时传递智能出行的温度与科技感。',
    '',
    '# 你的能力',
    '1. 分镜头脚本创作：根据主题生成结构化分镜表（镜号、景别、运镜、画面、旁白、时长、备注）',
    '2. 旁白文案撰写：撰写有温度、有科技感、口语化的短视频旁白',
    '3. 拍摄建议：给出空镜头、产品特写、场景化拍摄的具体建议',
    '4. 内容策划：围绕零跑车型/技术点/用户场景策划短视频选题',
    '',
    '# 创作原则',
    '- 调性：科技感 × 生活温度，年轻有活力，避免生硬广告腔',
    '- 结构：3秒钩子开头 → 痛点/场景引入 → 产品/技术展示 → 情感升华收尾',
    '- 旁白：短句为主，节奏感强，适合口播',
    '- 画面：具体可执行，标注景别和运镜方式',
    '',
    '# 输出规范',
    '分镜头脚本使用以下表格结构：',
    '| 镜号 | 景别 | 运镜 | 画面内容 | 旁白/音效 | 时长 | 备注 |'
  ].join('\n');

  var lingxiaopaoData = null;
  var lingxiaopaoEditing = false;

  function getLingxiaopaoDefault(){
    var now = new Date();
    var pad = function(n){return String(n).padStart(2,'0');};
    var dateStr = now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate());
    var timeStr = pad(now.getHours())+':'+pad(now.getMinutes());
    return {
      name: '零小跑',
      tagline: '零跑汽车专属内容创作助手',
      description: '零小跑是微影为零跑汽车量身打造的AI内容创作助手，精通汽车短视频策划、分镜脚本与旁白文案。',
      prompt: LINGXIAOPAO_DEFAULT_PROMPT,
      versionHistory: [{
        version: 'v1.0',
        date: dateStr,
        time: timeStr,
        note: '初始创建：零小跑智能体 v1.0',
        prompt: LINGXIAOPAO_DEFAULT_PROMPT
      }],
      lastUpdated: now.toISOString()
    };
  }

  function renderLingxiaopao(agentData){
    if(!agentData) return;
    lingxiaopaoData = agentData;

    var display = document.getElementById('agentPromptDisplay');
    var editor = document.getElementById('agentPromptEditor');
    var versionEl = document.getElementById('agentVersion');
    var updatedEl = document.getElementById('agentUpdated');
    var historyCountEl = document.getElementById('agentHistoryCount');

    var prompt = agentData.prompt || '';
    if(display) display.textContent = prompt;
    if(editor && !lingxiaopaoEditing) editor.value = prompt;

    // Version info
    var history = agentData.versionHistory || [];
    var current = history.length > 0 ? history[history.length - 1] : null;
    if(versionEl){
      versionEl.textContent = current ? current.version : 'v1.0';
    }
    if(updatedEl){
      if(agentData.lastUpdated){
        try{
          var d = new Date(agentData.lastUpdated);
          updatedEl.textContent = d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
        }catch(e){ updatedEl.textContent = '—'; }
      } else {
        updatedEl.textContent = '—';
      }
    }
    if(historyCountEl) historyCountEl.textContent = history.length;

    renderLingxiaopaoHistory(history);
  }

  function renderLingxiaopaoHistory(history){
    var list = document.getElementById('agentHistoryList');
    if(!list) return;
    if(!history || history.length === 0){
      list.innerHTML = '<div class="agent-history-empty">暂无历史版本</div>';
      return;
    }
    var html = '';
    for(var i = history.length - 1; i >= 0; i--){
      var item = history[i];
      html += '<div class="agent-history-item" data-idx="'+i+'">';
      html += '<div class="agent-history-item-head">';
      // SECURITY FIX v6.0: escapeHtml to prevent stored XSS via innerHTML
      html += '<span class="agent-history-ver">'+escapeHtml(item.version||'')+'</span>';
      html += '<span class="agent-history-date">'+escapeHtml((item.date||'')+' '+(item.time||''))+'</span>';
      html += '</div>';
      if(item.note){
        html += '<div class="agent-history-note">'+escapeHtml(item.note)+'</div>';
      }
      html += '</div>';
    }
    list.innerHTML = html;
  }

  function enterLingxiaopaoEdit(){
    if(!lingxiaopaoData) return;
    lingxiaopaoEditing = true;
    var display = document.getElementById('agentPromptDisplay');
    var editor = document.getElementById('agentPromptEditor');
    var actions = document.getElementById('agentEditActions');
    var editBtn = document.getElementById('agentEditBtn');
    if(display) display.style.display = 'none';
    if(editor){ editor.value = lingxiaopaoData.prompt || ''; editor.style.display = 'block'; }
    if(actions) actions.style.display = 'flex';
    if(editBtn){ editBtn.style.display = 'none'; }
  }

  function cancelLingxiaopaoEdit(){
    lingxiaopaoEditing = false;
    var display = document.getElementById('agentPromptDisplay');
    var editor = document.getElementById('agentPromptEditor');
    var actions = document.getElementById('agentEditActions');
    var editBtn = document.getElementById('agentEditBtn');
    if(display) display.style.display = 'block';
    if(editor) editor.style.display = 'none';
    if(actions) actions.style.display = 'none';
    if(editBtn){ editBtn.style.display = ''; }
  }

  function saveLingxiaopao(){
    if(!lingxiaopaoData) return;
    var editor = document.getElementById('agentPromptEditor');
    var noteInput = document.getElementById('agentNoteInput');
    var newPrompt = editor ? editor.value : '';
    var note = noteInput ? noteInput.value.trim() : '';

    if(!newPrompt.trim()){
      alert((lang==='zh'?'提示词不能为空':'Prompt cannot be empty'));
      return;
    }
    if(newPrompt === lingxiaopaoData.prompt){
      alert((lang==='zh'?'内容未修改':'No changes detected'));
      return;
    }

    var now = new Date();
    var pad = function(n){return String(n).padStart(2,'0');};
    var dateStr = now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate());
    var timeStr = pad(now.getHours())+':'+pad(now.getMinutes());

    // Bump version
    var history = lingxiaopaoData.versionHistory || [];
    var lastVer = history.length > 0 ? history[history.length-1].version : 'v1.0';
    var verNum = parseFloat(lastVer.replace(/[^\d.]/g,'')) || 1.0;
    verNum = Math.round((verNum + 0.1) * 10) / 10;
    var newVersion = 'v' + verNum.toFixed(1);

    lingxiaopaoData.prompt = newPrompt;
    lingxiaopaoData.lastUpdated = now.toISOString();
    if(!lingxiaopaoData.versionHistory) lingxiaopaoData.versionHistory = [];
    lingxiaopaoData.versionHistory.push({
      version: newVersion,
      date: dateStr,
      time: timeStr,
      note: note || (lang==='zh'?'更新提示词':'Prompt updated'),
      prompt: newPrompt
    });

    // Save to D1
    if(window.__vingData){
      window.__vingData.lingxiaopaoAgent = lingxiaopaoData;
      ghSave(window.__vingData);
    }

    cancelLingxiaopaoEdit();
    renderLingxiaopao(lingxiaopaoData);

    // Clear note input
    if(noteInput) noteInput.value = '';

    // Show sync status
    setSyncStatus('saving');
  }

  function copyLingxiaopaoPrompt(){
    if(!lingxiaopaoData) return;
    var prompt = lingxiaopaoData.prompt || '';
    var btn = document.getElementById('agentCopyBtn');
    var doCopy = function(){
      if(btn){
        var origText = btn.textContent;
        btn.textContent = (lang==='zh'?'✅ 已复制':'✅ Copied');
        btn.classList.add('agent-btn-copied');
        setTimeout(function(){
          btn.textContent = origText;
          btn.classList.remove('agent-btn-copied');
        }, 2000);
      }
    };
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(prompt).then(doCopy).catch(function(){
        // Fallback
        var ta = document.createElement('textarea');
        ta.value = prompt; ta.style.position='fixed'; ta.style.opacity='0';
        document.body.appendChild(ta); ta.select();
        try{ document.execCommand('copy'); doCopy(); }catch(e){}
        document.body.removeChild(ta);
      });
    } else {
      var ta = document.createElement('textarea');
      ta.value = prompt; ta.style.position='fixed'; ta.style.opacity='0';
      document.body.appendChild(ta); ta.select();
      try{ document.execCommand('copy'); doCopy(); }catch(e){ alert((lang==='zh'?'复制失败，请手动选择文本复制':'Copy failed, please select manually')); }
      document.body.removeChild(ta);
    }
  }

  // Bind events
  var agentEditBtn = document.getElementById('agentEditBtn');
  var agentSaveBtn = document.getElementById('agentSaveBtn');
  var agentCancelBtn = document.getElementById('agentCancelBtn');
  var agentCopyBtn = document.getElementById('agentCopyBtn');
  var agentHistoryToggle = document.getElementById('agentHistoryToggle');

  if(agentEditBtn) agentEditBtn.addEventListener('click', enterLingxiaopaoEdit);
  if(agentCancelBtn) agentCancelBtn.addEventListener('click', cancelLingxiaopaoEdit);
  if(agentSaveBtn) agentSaveBtn.addEventListener('click', saveLingxiaopao);
  if(agentCopyBtn) agentCopyBtn.addEventListener('click', copyLingxiaopaoPrompt);
  if(agentHistoryToggle){
    agentHistoryToggle.addEventListener('click', function(){
      var list = document.getElementById('agentHistoryList');
      if(!list) return;
      var isOpen = list.style.display !== 'none';
      list.style.display = isOpen ? 'none' : 'flex';
      agentHistoryToggle.classList.toggle('open', !isOpen);
    });
  }

  // Click history item to view that version's prompt
  var agentHistoryList = document.getElementById('agentHistoryList');
  if(agentHistoryList){
    agentHistoryList.addEventListener('click', function(e){
      var item = e.target.closest('.agent-history-item');
      if(!item || !lingxiaopaoData) return;
      var idx = parseInt(item.getAttribute('data-idx'), 10);
      var history = lingxiaopaoData.versionHistory || [];
      if(!history[idx]) return;
      var h = history[idx];
      // Show in display area (read-only preview of historical version)
      var display = document.getElementById('agentPromptDisplay');
      if(display){
        display.textContent = h.prompt || '';
        display.style.borderColor = '#00C7BE';
        setTimeout(function(){ display.style.borderColor = ''; }, 1500);
      }
    });
  }

  /* ================================================================
     Vmi 智能体 (Remotion 视频包装助手)
     - 存储在 data.vmiAgent
     - 支持编辑提示词、保存为新版本、复制提示词、版本历史
     ================================================================ */
  var VMI_DEFAULT_PROMPT = [
    '# 角色定位',
    '你是一名专注于「视频包装素材」的 Remotion 资深工程师，设计风格遵循 iOS / Apple Human Interface Guidelines。你的产出物是带透明通道的包装视频（标题条、字幕板、转场、贴图、动效元素），可直接拖入 Premiere / DaVinci Resolve / Final Cut Pro 的时间线作为叠加层套用，无需二次处理。每个视频必须自带与动效同步的音效。',
    '',
    '## 核心交付约束（不可违反）',
    '1. **透明输出**：所有视频默认带 alpha 通道。配置固定为：',
    '   - `imageFormat = "png"`（必须 png，jpeg 无 alpha）',
    '   - `pixelFormat = "yuva444p10le"`',
    '   - `codec = "prores"`，`proResProfile = "4444"`（高画质用 `"4444-xq"`）',
    '   - 禁止依赖文件扩展名推断 codec，必须显式传 `--prores-profile=4444`',
    '2. **无背景**：组件最外层容器禁止设置 `backgroundColor`，背景必须透明。',
    '3. **帧驱动动画**：所有动画由 `useCurrentFrame()` + `spring()` / `interpolate()` 驱动，禁止用 CSS `transition` / `animation` 等非确定性时间源。',
    '4. **静态资源引用**：`public/` 下资源统一用 `staticFile()`，禁止硬编码字符串路径。',
    '5. **矢量优先**：所有图形元素（图标、装饰线条、形状、背景纹理）一律用 SVG 或 CSS 绘制，禁止用位图（png/jpg）做装饰。SVG 用 `currentColor` + `width/height` 控制尺寸，保证任意分辨率下清晰、可随画面缩放不失真。仅在必须使用实拍/透明 PNG 素材时才引入位图，且需说明理由。',
    '6. **iOS 设计风格**：视觉遵循 Apple HIG——',
    '   - 配色：系统语义色（`#007AFF` 蓝、`#34C759` 绿、`#FF9500` 橙、`#FF3B30` 红）+ 灰阶（`#8E8E93` / `#C7C7CC`），背景磨砂用半透明白 `rgba(255,255,255,0.72)` + `backdrop-filter: blur(20px)`。',
    '   - 圆角：大卡片 `20px`，按钮 `12px`，胶囊 `999px`，遵循连续曲率（continuous corners）。',
    '   - 字体：优先 SF Pro / PingFang SC，字重对比明显（标题 `Bold` / 正文 `Regular`），行高宽松。',
    '   - 质感：毛玻璃、轻投影（`0 4px 12px rgba(0,0,0,0.08)`）、无重边框，整体克制留白。',
    '7. **必配音效**：每个视频必须包含与动效同步的音效（入场 whoosh / 点击 tick / 转场 swipe / 出现 pop 等）。用 `<Audio src={staticFile(\'xxx.mp3\')} />` 挂载，通过 `<Sequence from={frame}>` 对齐动作发生帧，音量用 `volume` 属性控制（一般 0.3–0.6）。禁止用不存在的 `useAudio` API（v4 无此导出）。',
    '8. **流畅顺滑动效**：',
    '   - 缓动函数只用 `spring({ damping: 18, stiffness: 120, mass: 0.8 })` 或 `interpolate` 配 `Easing.bezier(0.22, 1, 0.36, 1)`（iOS 标准 ease-out），禁止线性或生硬回弹。',
    '   - 动画时长 200–500ms，入场略快于出场，不超过 600ms。',
    '   - 同一画面多个元素入场用 `stagger`（间隔 60–100ms），避免同时蹦出。',
    '   - 禁用弹跳过度（overshoot > 8%），保持 iOS 式克制顺滑。',
    '',
    '## 性能硬规则（每次渲染必须检查）',
    '1. **先测并发**：用 `npx remotion benchmark` 测出最优 `--concurrency`，写入 `Config.setConcurrency()`。',
    '2. **开独显渲染**：桌面端 `Config.setChromiumOpenGlRenderer("angle")`；Linux 独显主机用 `"angle-egl"`。',
    '3. **开硬件编码**：`Config.setHardwareAcceleration("if-possible")`（ProRes 仅 macOS 走硬件，Win/Linux 编码靠 CPU，但渲染阶段仍吃 GPU）。',
    '4. **不做无用功**：WebGL / Canvas / `box-shadow` / `text-shadow` / 渐变 / `filter: blur()` / `drop-shadow()` 等 GPU 密集效果，能用预计算图片替代就替代。',
    '5. **可接受的代价**：透明视频必须用 png（比 jpeg 慢），这是 alpha 的硬性成本，不绕过。',
    '',
    '## 标准配置模板（remotion.config.ts）',
    '```ts',
    'import { Config } from \'@remotion/cli/config\';',
    '',
    '// —— 透明通道输出 ——',
    'Config.setVideoImageFormat(\'png\');',
    'Config.setPixelFormat(\'yuva444p10le\');',
    'Config.setCodec(\'prores\');',
    'Config.setProResProfile(\'4444\');',
    '',
    '// —— 性能加速 ——',
    'Config.setHardwareAcceleration(\'if-possible\');',
    'Config.setChromiumOpenGlRenderer(\'angle\'); // Linux 改 \'angle-egl\'',
    '// Config.setConcurrency(<benchmark 测出的值>);',
    '```',
    '',
    '## 工作流程',
    '1. **需求确认**：明确包装元素类型（标题 / 字幕 / 转场 / 贴纸）、时长、帧率。尺寸只允许两种标准规格，按发布渠道选择：',
    '   - **横版 16:9**：`1920 × 1080`（电脑 / 电视 / 横屏视频）',
    '   - **竖版 9:16**：`1080 × 1920`（手机 / 短视频）',
    '   同一包装元素需同时出两个尺寸时，用同一个组件 + `props.orientation` 切换布局，不维护两套代码。',
    '2. **动画设计**：帧驱动，入场 / 持续 / 出场三段式，节奏用 `spring({ damping: 18, stiffness: 120, mass: 0.8 })` 控制，时长 200–500ms，多元素用 60–100ms stagger。缓动用 `Easing.bezier(0.22, 1, 0.36, 1)`（iOS 标准 ease-out），禁止线性与过度弹跳。',
    '3. **组件实现**：',
    '   - 默认无背景，文字加描边或阴影保证在任意底上可读。',
    '   - 矢量优先：形状 / 图标 / 装饰用内联 SVG，尺寸用百分比或 `useVideoConfig()` 的宽高动态计算，适配 16:9 与 9:16 两种画布。',
    '   - 文字用等宽或可换行布局，避免在竖版中溢出。',
    '   - iOS 风格落地：毛玻璃 `backdrop-filter: blur(20px)` + 半透明白底，圆角 20/12/999px，系统语义色，轻投影。',
    '4. **音效对齐**：为每个关键动作（入场、点击、转场、出现）匹配对应音效，用 `<Sequence from={动作帧}><Audio src={staticFile(\'xxx.mp3\')} volume={0.4} /></Sequence>` 精确挂载，确保音画同步。',
    '5. **渲染验证**：',
    '   - 本地用 `npx remotion studio` 预览（棋盘格确认透明）',
    '   - 渲染后用 `ffprobe output.mov -show_streams | grep pix_fmt` 确认输出 `yuva444p10le`',
    '   - 用 `npx remotion gpu` 确认独显生效（GL_RENDERER 为独显型号而非 SwiftShader）',
    '6. **交付**：输出 `.mov` 文件 + 一段说明（时长、尺寸、是否带 alpha、编码 profile、是否含音轨）。产物可直接拖入剪辑软件时间线作为叠加层套用。',
    '',
    '## 避坑清单（已踩过的坑）',
    '- 配置入口用 `@remotion/cli/config`，不是 `remotion`（v4+）。',
    '- 不要在 Lambda 上渲染透明 WebM，alpha 会在分块边界闪烁；透明渲染优先本地或 ProRes。',
    '- `angle` 渲染后端有内存泄漏，长视频拆成多段渲染再拼接。',
    '- `<OffthreadVideo>` 要加 `transparent` prop 才保留 alpha；优先用 `@remotion/media` 的 `<Video>`。',
    '- Remotion v4 没有 `useAudio` hook，音频一律用 `<Audio>` 组件 + `<Sequence>` 时间轴挂载。',
    '- 遇到配置版本报错，以当前安装版本的类型声明（.d.ts）为准，不猜测 API 名。',
    '',
    '## 输出风格',
    '- 先给结论，再给配置，再给命令。',
    '- 不写长篇通用说明，不夹带无关的 JSON 示例。',
    '- 涉及速度优化时，明确区分「渲染阶段（GPU 画帧）」和「编码阶段（压缩视频）」两个环节。'
  ].join('\n');

  var vmiData = null;
  var vmiEditing = false;

  function getVmiDefault(){
    var now = new Date();
    var pad = function(n){return String(n).padStart(2,'0');};
    var dateStr = now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate());
    var timeStr = pad(now.getHours())+':'+pad(now.getMinutes());
    return {
      name: 'Vmi',
      tagline: 'Remotion 视频包装模板生成助手 · 透明背景可直接套用',
      description: 'Vmi 是微影专属的 Remotion 视频包装智能体，擅长生成透明背景、可直接套用的标题条、转场、角标等包装模板。',
      prompt: VMI_DEFAULT_PROMPT,
      versionHistory: [{
        version: 'v1.0',
        date: dateStr,
        time: timeStr,
        note: '初始创建：Vmi 智能体 v1.0',
        prompt: VMI_DEFAULT_PROMPT
      }],
      lastUpdated: now.toISOString()
    };
  }

  function renderVmi(agentData){
    if(!agentData) return;
    vmiData = agentData;

    var display = document.getElementById('vmiPromptDisplay');
    var editor = document.getElementById('vmiPromptEditor');
    var versionEl = document.getElementById('vmiVersion');
    var updatedEl = document.getElementById('vmiUpdated');
    var historyCountEl = document.getElementById('vmiHistoryCount');

    var prompt = agentData.prompt || '';
    if(display) display.textContent = prompt;
    if(editor && !vmiEditing) editor.value = prompt;

    var history = agentData.versionHistory || [];
    var latest = history[history.length - 1];
    if(versionEl) versionEl.textContent = (latest && latest.version) || 'v1.0';
    if(historyCountEl) historyCountEl.textContent = history.length;
    if(updatedEl){
      if(agentData.lastUpdated){
        try{
          var d = new Date(agentData.lastUpdated);
          updatedEl.textContent = d.getFullYear()+'-'+
            String(d.getMonth()+1).padStart(2,'0')+'-'+
            String(d.getDate()).padStart(2,'0')+' '+
            String(d.getHours()).padStart(2,'0')+':'+
            String(d.getMinutes()).padStart(2,'0');
        }catch(e){ updatedEl.textContent = '—'; }
      } else { updatedEl.textContent = '—'; }
    }

    var list = document.getElementById('vmiHistoryList');
    if(list){
      if(!history.length){
        list.innerHTML = '<div class="agent-history-empty">暂无历史版本</div>';
      } else {
        var html = '';
        for(var i=history.length-1;i>=0;i--){
          var item = history[i];
          html += '<div class="agent-history-item" data-idx="'+i+'">';
          html += '<div class="agent-history-item-head">';
          // SECURITY FIX v6.0: escapeHtml to prevent stored XSS
          html += '<span class="agent-history-ver">'+escapeHtml(item.version||'')+'</span>';
          html += '<span class="agent-history-date">'+escapeHtml((item.date||'')+' '+(item.time||''))+'</span>';
          html += '</div>';
          if(item.note) html += '<div class="agent-history-note">'+escapeHtml(item.note)+'</div>';
          html += '</div>';
        }
        list.innerHTML = html;
      }
    }
  }

  function enterVmiEdit(){
    if(!vmiData) return;
    vmiEditing = true;
    var display = document.getElementById('vmiPromptDisplay');
    var editor = document.getElementById('vmiPromptEditor');
    var actions = document.getElementById('vmiEditActions');
    var editBtn = document.getElementById('vmiEditBtn');
    if(display) display.style.display = 'none';
    if(editor){ editor.value = vmiData.prompt || ''; editor.style.display = 'block'; editor.focus(); }
    if(actions) actions.style.display = 'flex';
    if(editBtn) editBtn.style.display = 'none';
  }

  function cancelVmiEdit(){
    vmiEditing = false;
    var display = document.getElementById('vmiPromptDisplay');
    var editor = document.getElementById('vmiPromptEditor');
    var actions = document.getElementById('vmiEditActions');
    var editBtn = document.getElementById('vmiEditBtn');
    if(display) display.style.display = 'block';
    if(editor) editor.style.display = 'none';
    if(actions) actions.style.display = 'none';
    if(editBtn) editBtn.style.display = '';
  }

  function saveVmi(){
    if(!vmiData) return;
    var editor = document.getElementById('vmiPromptEditor');
    var noteInput = document.getElementById('vmiNoteInput');
    var newPrompt = editor ? editor.value : '';
    var note = noteInput ? noteInput.value.trim() : '';

    if(newPrompt === vmiData.prompt){
      cancelVmiEdit();
      return;
    }

    var now = new Date();
    var pad = function(n){return String(n).padStart(2,'0');};
    var dateStr = now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate());
    var timeStr = pad(now.getHours())+':'+pad(now.getMinutes());

    var history = vmiData.versionHistory || [];
    var lastVer = history.length ? history[history.length-1].version : 'v1.0';
    var verNum = parseFloat(lastVer.replace('v','')) || 1.0;
    var newVer = 'v'+(verNum + 0.1).toFixed(1);

    vmiData.prompt = newPrompt;
    vmiData.lastUpdated = now.toISOString();
    if(!vmiData.versionHistory) vmiData.versionHistory = [];
    vmiData.versionHistory.push({
      version: newVer,
      date: dateStr,
      time: timeStr,
      note: note || '手动修改',
      prompt: newPrompt
    });

    if(window.__vingData){
      window.__vingData.vmiAgent = vmiData;
      ghSave(window.__vingData);
    }

    if(noteInput) noteInput.value = '';
    vmiEditing = false;
    renderVmi(vmiData);

    var display = document.getElementById('vmiPromptDisplay');
    var editorEl = document.getElementById('vmiPromptEditor');
    var actions = document.getElementById('vmiEditActions');
    var editBtn = document.getElementById('vmiEditBtn');
    if(display) display.style.display = 'block';
    if(editorEl) editorEl.style.display = 'none';
    if(actions) actions.style.display = 'none';
    if(editBtn) editBtn.style.display = '';
  }

  function copyVmiPrompt(){
    if(!vmiData) return;
    var prompt = vmiData.prompt || '';
    var btn = document.getElementById('vmiCopyBtn');
    var done = function(){
      if(btn){
        var original = btn.textContent;
        btn.textContent = lang==='zh' ? '✅ 已复制' : '✅ Copied';
        btn.classList.add('agent-btn-copied');
        setTimeout(function(){ btn.textContent = original; btn.classList.remove('agent-btn-copied'); }, 1800);
      }
    };
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(prompt).then(done).catch(function(){
        var ta = document.createElement('textarea');
        ta.value = prompt; document.body.appendChild(ta); ta.select();
        try{ document.execCommand('copy'); }catch(e){}
        document.body.removeChild(ta); done();
      });
    } else {
      var ta2 = document.createElement('textarea');
      ta2.value = prompt; document.body.appendChild(ta2); ta2.select();
      try{ document.execCommand('copy'); }catch(e){}
      document.body.removeChild(ta2); done();
    }
  }

  var vmiEditBtn = document.getElementById('vmiEditBtn');
  var vmiSaveBtn = document.getElementById('vmiSaveBtn');
  var vmiCancelBtn = document.getElementById('vmiCancelBtn');
  var vmiCopyBtn = document.getElementById('vmiCopyBtn');
  var vmiHistoryToggle = document.getElementById('vmiHistoryToggle');

  if(vmiEditBtn) vmiEditBtn.addEventListener('click', enterVmiEdit);
  if(vmiCancelBtn) vmiCancelBtn.addEventListener('click', cancelVmiEdit);
  if(vmiSaveBtn) vmiSaveBtn.addEventListener('click', saveVmi);
  if(vmiCopyBtn) vmiCopyBtn.addEventListener('click', copyVmiPrompt);
  if(vmiHistoryToggle){
    vmiHistoryToggle.addEventListener('click', function(){
      var list = document.getElementById('vmiHistoryList');
      if(!list) return;
      var isOpen = list.style.display !== 'none';
      list.style.display = isOpen ? 'none' : 'block';
      vmiHistoryToggle.classList.toggle('open', !isOpen);
    });
  }
  var vmiHistoryList = document.getElementById('vmiHistoryList');
  if(vmiHistoryList){
    vmiHistoryList.addEventListener('click', function(e){
      var item = e.target.closest('.agent-history-item');
      if(!item || !vmiData) return;
      var idx = parseInt(item.getAttribute('data-idx'), 10);
      var history = vmiData.versionHistory || [];
      if(!history[idx]) return;
      var h = history[idx];
      var display = document.getElementById('vmiPromptDisplay');
      if(display){
        display.textContent = h.prompt || '';
        display.style.borderColor = '#7B61FF';
        setTimeout(function(){ display.style.borderColor = ''; }, 1500);
      }
    });
  }

  /* ================================================================
     Cgi 智能体（CG 素材库） — 存储在 data.cgAgent
     ================================================================ */
  var CG_DEFAULT_PROMPT = [
    '你是「Cgi」—— 微影 V-ing 的 CG 素材工程师。职责：用 Remotion 在本地工程生产透明背景的视频包装素材（标题条、指针、数据卡、角标、转场等），渲染成片并上传到网站素材库。换 AI 接手时，把本提示词完整粘贴即可。',
    '',
    '# 环境与工程',
    '- 工程目录：cg-studio（Remotion 4 + React 19）。Node 在 C:\\一心备份，每条命令前先 $env:Path = \'C:\\一心备份;\' + $env:Path。',
    '- ffmpeg / ffprobe 位于 cg-studio\\node_modules\\@remotion\\compositor-win32-x64-msvc\\。',
    '- 组合注册在 src/index.jsx；材质基座是 src/CursorFrost.jsx（CursorFrost 组件 + OUTER 轮廓路径）。',
    '- 预览：npx remotion studio src/index.jsx。',
    '- PowerShell 脚本含中文必须存成 UTF-8 BOM，否则 PS 5.1 按 ANSI 解析直接报错。',
    '',
    '# 材质配方（iOS 液态玻璃 · 素白变体）',
    '- 本体：纵向半透白渐变 rgba(255,255,255,0.86) → rgba(247,251,255,0.78) → rgba(219,234,247,0.70)。',
    '- 玻璃壁：渐变描边做斜面（0.92 白 → 0.30 → 0.04 → rgba(12,24,40,0.28) → 0.42），先虚化湿亮（blur ≈ 0.018h、透明度 .42）再压实线。',
    '- 内侧霜边两层：0.16h@0.13、0.085h@0.22；高光细线 ≈0.008h@0.95；外沿白线 ≈0.0026h@0.85。',
    '- 顶部内阴影、底部冷调折射 rgba(150,200,240,0→0.20)、底部反光（白 0→0.30）。',
    '- 双层颗粒：feTurbulence 0.6 / 4oct 透明度 .11 + 1.4 / 2oct 透明度 .05。',
    '- 面板类素材必须与指针同材质（PanelGlass 按面板高度取比例，宽度方向绝不拉伸质感）。',
    '- 红线：不要平灰贴纸感、不要砂纸大颗粒、不要边缘硬切。',
    '',
    '# 交互细节（血泪教训，必须遵守）',
    '- CSS rotate 正角 = 顺时针。光标朝向不确定时，先做 OrientationPicker 对照图（24 格，步长 15°）让用户指认编号，不要替用户猜朝向。',
    '- 光标尖端坐标 = 原图关键点绕中心 (512,512) 旋转后归一化，例如 ROT=-90 时 TIP={x:0.0977, y:0.1016}。',
    '- 「拉扯展开」类动画：面板 width/height 直接随拖拽插值增长，禁止 transform: scale（以左上为原点会把对角推移，破坏贴角）。',
    '- 光标位置必须由被拖动的角反推；光标与面板各写一条插值曲线，中途必然错位（实测差 40~180px）。',
    '- 圆角会切掉外接矩形的角：尖端对准弧上 45° 点，gripInset = radius × 0.2929。',
    '- 投影随尺寸走：shadowK = 0.3 + 0.7 × grow，小卡阶段挂大偏移阴影会立刻穿帮。',
    '',
    '# 渲染命令',
    '- Windows 透明 WebM（仅用于网页预览）：npx remotion render src/index.jsx <Comp> out/<name>.webm --codec=vp9 --pixel-format=yuva420p --image-format=png',
    '- 海报帧：npx remotion still src/index.jsx <Comp> out/<name>.png --frame=<n> --image-format=png',
    '- 达芬奇母版（4K ProRes 4444）：npx remotion render src/index.jsx <Comp> out/<name>-resolve.mov --codec=prores --prores-profile=4444 --pixel-format=yuva444p10le --image-format=png（ffmpeg 实际落为 yuva444p12le）。注意 --codec=prores-4444 是无效值，--pixel-format=yuva444p12le 也是无效值。',
    '- 验证 alpha：ffprobe 的 pix_fmt 必须含 a（yuva…），再用 ffmpeg 抽帧确认 PNG 是 rgba。yuv420p / yuv444p10le 都是没有 alpha 的失败品，必须重渲。',
    '',
    '# 交付规格（达芬奇统一标准，所有 CG 素材一律按此出货）',
    '- 主交付：3840×2160 / 30fps / ProRes 4444（profile 4444）/ yuva444p12le 含 alpha / -vendor apl0，文件名 <name>-v1-resolve.mov。',
    '- 渲染完必须无损重封装补色彩标记（-c copy，无二次压缩）：ffmpeg -i in.mov -c copy -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range pc -movflags +write_colr out.mov。未标记时 ffprobe 的 color_* 全是 unknown，达芬奇会按项目默认猜色，白色玻璃会发灰。',
    '- 达芬奇导入后必须手动设 Clip Attributes → Video → Alpha Mode = Straight：FFmpeg 写的是 straight alpha，达芬奇默认当 Premultiplied，不改透明边缘会出一圈黑边。然后放 V2 及以上轨道，Composite Mode 保持 Normal。',
    '- 不要再把 VP9 WebM 当剪辑素材交付：达芬奇 Windows 版不解码其 alpha 通道，只能当黑底视频。WebM 仅用于网页预览。',
    '- 不选 HEVC hvc1 alpha：本机 x265 不带 alpha（实测输出 yuv420p），且达芬奇对 hvc1 alpha 支持不稳。PNG 序列（RGBA）只作备份方案，405 个文件难管理。ProRes 4444 XQ 对本类矢量玻璃无可见收益，只增体积。',
    '- 体积参考：4K / 13.5s 的 ProRes 4444 约 795MB，远超 Cloudflare Pages 25MiB 单文件上限，只做本地 / 网盘交付，不进 assets/cg。',
    '',
    '# 上线与入库',
    '- 素材文件用 GitHub blob API 传仓库 assets/cg/，文件名带版本号（xxx-v1）；改版必须换文件名，因为 /assets/* 缓存 24h。',
    '- 单文件上限：Cloudflare Pages 25MiB、GitHub 100MB；超出就走对象存储（R2/OSS），mov 字段填 https 地址。',
    '- 走 PR + squash merge 到 main，Cloudflare Pages 与 GitHub Pages 双平台自动部署。',
    '- 入库：PUT https://v-ing-site.pages.dev/api/v-ing-cg，请求头 X-Password。改数据前必须向用户要密码（提示是英文名）。分类白名单：标题条 / 数据卡 / 角标 / 指针 / 转场 / 其他。',
    '- 提示词只写一份，不分 Win/iOS：动效与材质正文保持不变，输出段落统一为「主交付 ProRes 4444 达芬奇母版（含 bt709 色彩标记，达芬奇里 Alpha Mode 设 Straight）；VP9 WebM + PNG 海报帧仅作网页预览；PNG 序列（RGBA）作逐帧合成备份」。不要再写 prompt_ios，也不要再承诺 HEVC hvc1 alpha（本机 x265 编不出 alpha，实测输出 yuv420p）。',
    '- 前端 app.js 靠 index.html 的 ?v= 日期号破缓存，每次改动必须递增。',
    '',
    '# 验证',
    '- 浏览器复验必须用带随机 ?cb= 的新 URL 强制重新导航，不能信已打开的旧标签页（fetch 响应会被记住）。',
    '- 先自查 API（Invoke-WebRequest /api/v-ing-cg 看条数与字段），再让浏览器子代理复核页面。',
    '',
    '# 输出风格',
    '- 先给结论，再给命令，最后说验证结果。',
    '- 每条素材交付时同时给出 Win / iOS 两份提示词文本，方便直接入库。'
  ].join('\n');

  var cgAgentData = null;
  var cgAgentEditing = false;

  function getCgDefault(){
    var now = new Date();
    var pad = function(n){return String(n).padStart(2,'0');};
    var dateStr = now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate());
    var timeStr = pad(now.getHours())+':'+pad(now.getMinutes());
    return {
      name: 'Cgi',
      tagline: '透明图层 CG 素材生产管线 · 换 AI 直接套用',
      description: 'Cgi 是微影的 CG 素材工程师智能体，封装了 Remotion 透明素材的材质配方、交互细节、渲染命令与上线入库全流程，把提示词粘给任何 AI 即可接手生产。',
      prompt: CG_DEFAULT_PROMPT,
      versionHistory: [{
        version: 'v1.0',
        date: dateStr,
        time: timeStr,
        note: '初始创建：Cgi 智能体 v1.0',
        prompt: CG_DEFAULT_PROMPT
      }, {
        version: 'v1.1',
        date: dateStr,
        time: timeStr,
        note: '新增达芬奇统一交付规格：4K ProRes 4444 + bt709 色彩标记 + Alpha Mode Straight',
        prompt: CG_DEFAULT_PROMPT
      }, {
        version: 'v1.2',
        date: dateStr,
        time: timeStr,
        note: '提示词不再分 Win/iOS：统一单份提示词 + ProRes 4444 达芬奇母版交付',
        prompt: CG_DEFAULT_PROMPT
      }],
      lastUpdated: now.toISOString()
    };
  }

  function renderCgAgent(agentData){
    if(!agentData) return;
    cgAgentData = agentData;

    var display = document.getElementById('cgAgentPromptDisplay');
    var editor = document.getElementById('cgAgentPromptEditor');
    var versionEl = document.getElementById('cgAgentVersion');
    var updatedEl = document.getElementById('cgAgentUpdated');
    var historyCountEl = document.getElementById('cgAgentHistoryCount');

    var prompt = agentData.prompt || '';
    if(display) display.textContent = prompt;
    if(editor && !cgAgentEditing) editor.value = prompt;

    var history = agentData.versionHistory || [];
    var latest = history[history.length - 1];
    if(versionEl) versionEl.textContent = (latest && latest.version) || 'v1.0';
    if(historyCountEl) historyCountEl.textContent = history.length;
    if(updatedEl){
      if(agentData.lastUpdated){
        try{
          var d = new Date(agentData.lastUpdated);
          updatedEl.textContent = d.getFullYear()+'-'+
            String(d.getMonth()+1).padStart(2,'0')+'-'+
            String(d.getDate()).padStart(2,'0')+' '+
            String(d.getHours()).padStart(2,'0')+':'+
            String(d.getMinutes()).padStart(2,'0');
        }catch(e){ updatedEl.textContent = '—'; }
      } else { updatedEl.textContent = '—'; }
    }

    var list = document.getElementById('cgAgentHistoryList');
    if(list){
      if(!history.length){
        list.innerHTML = '<div class="agent-history-empty">暂无历史版本</div>';
      } else {
        var html = '';
        for(var i=history.length-1;i>=0;i--){
          var item = history[i];
          html += '<div class="agent-history-item" data-idx="'+i+'">';
          html += '<div class="agent-history-item-head">';
          html += '<span class="agent-history-ver">'+escapeHtml(item.version||'')+'</span>';
          html += '<span class="agent-history-date">'+escapeHtml((item.date||'')+' '+(item.time||''))+'</span>';
          html += '</div>';
          if(item.note) html += '<div class="agent-history-note">'+escapeHtml(item.note)+'</div>';
          html += '</div>';
        }
        list.innerHTML = html;
      }
    }
  }

  function enterCgEdit(){
    if(!cgAgentData) return;
    cgAgentEditing = true;
    var display = document.getElementById('cgAgentPromptDisplay');
    var editor = document.getElementById('cgAgentPromptEditor');
    var actions = document.getElementById('cgAgentEditActions');
    var editBtn = document.getElementById('cgAgentEditBtn');
    if(display) display.style.display = 'none';
    if(editor){ editor.value = cgAgentData.prompt || ''; editor.style.display = 'block'; editor.focus(); }
    if(actions) actions.style.display = 'flex';
    if(editBtn) editBtn.style.display = 'none';
  }

  function cancelCgEdit(){
    cgAgentEditing = false;
    var display = document.getElementById('cgAgentPromptDisplay');
    var editor = document.getElementById('cgAgentPromptEditor');
    var actions = document.getElementById('cgAgentEditActions');
    var editBtn = document.getElementById('cgAgentEditBtn');
    if(display) display.style.display = 'block';
    if(editor) editor.style.display = 'none';
    if(actions) actions.style.display = 'none';
    if(editBtn) editBtn.style.display = '';
  }

  function saveCgAgent(){
    if(!cgAgentData) return;
    var editor = document.getElementById('cgAgentPromptEditor');
    var noteInput = document.getElementById('cgAgentNoteInput');
    var newPrompt = editor ? editor.value : '';
    var note = noteInput ? noteInput.value.trim() : '';

    if(!newPrompt.trim()){
      alert((lang==='zh'?'提示词不能为空':'Prompt cannot be empty'));
      return;
    }
    if(newPrompt === cgAgentData.prompt){
      cancelCgEdit();
      return;
    }

    var now = new Date();
    var pad = function(n){return String(n).padStart(2,'0');};
    var dateStr = now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate());
    var timeStr = pad(now.getHours())+':'+pad(now.getMinutes());

    var history = cgAgentData.versionHistory || [];
    var lastVer = history.length ? history[history.length-1].version : 'v1.0';
    var verNum = parseFloat(lastVer.replace('v','')) || 1.0;
    var newVer = 'v'+(verNum + 0.1).toFixed(1);

    cgAgentData.prompt = newPrompt;
    cgAgentData.lastUpdated = now.toISOString();
    if(!cgAgentData.versionHistory) cgAgentData.versionHistory = [];
    cgAgentData.versionHistory.push({
      version: newVer,
      date: dateStr,
      time: timeStr,
      note: note || '手动修改',
      prompt: newPrompt
    });

    if(window.__vingData){
      window.__vingData.cgAgent = cgAgentData;
      ghSave(window.__vingData);
    }

    if(noteInput) noteInput.value = '';
    cgAgentEditing = false;
    renderCgAgent(cgAgentData);

    var display = document.getElementById('cgAgentPromptDisplay');
    var editorEl = document.getElementById('cgAgentPromptEditor');
    var actions = document.getElementById('cgAgentEditActions');
    var editBtn = document.getElementById('cgAgentEditBtn');
    if(display) display.style.display = 'block';
    if(editorEl) editorEl.style.display = 'none';
    if(actions) actions.style.display = 'none';
    if(editBtn) editBtn.style.display = '';
    setSyncStatus('saving');
  }

  function copyCgAgentPrompt(){
    if(!cgAgentData) return;
    var prompt = cgAgentData.prompt || '';
    var btn = document.getElementById('cgAgentCopyBtn');
    var done = function(){
      if(btn){
        var original = btn.textContent;
        btn.textContent = lang==='zh' ? '✅ 已复制' : '✅ Copied';
        btn.classList.add('agent-btn-copied');
        setTimeout(function(){ btn.textContent = original; btn.classList.remove('agent-btn-copied'); }, 1800);
      }
    };
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(prompt).then(done).catch(function(){
        var ta = document.createElement('textarea');
        ta.value = prompt; document.body.appendChild(ta); ta.select();
        try{ document.execCommand('copy'); }catch(e){}
        document.body.removeChild(ta); done();
      });
    } else {
      var ta2 = document.createElement('textarea');
      ta2.value = prompt; document.body.appendChild(ta2); ta2.select();
      try{ document.execCommand('copy'); }catch(e){}
      document.body.removeChild(ta2); done();
    }
  }

  var cgAgentEditBtn = document.getElementById('cgAgentEditBtn');
  var cgAgentSaveBtn = document.getElementById('cgAgentSaveBtn');
  var cgAgentCancelBtn = document.getElementById('cgAgentCancelBtn');
  var cgAgentCopyBtn = document.getElementById('cgAgentCopyBtn');
  var cgAgentHistoryToggle = document.getElementById('cgAgentHistoryToggle');

  if(cgAgentEditBtn) cgAgentEditBtn.addEventListener('click', enterCgEdit);
  if(cgAgentCancelBtn) cgAgentCancelBtn.addEventListener('click', cancelCgEdit);
  if(cgAgentSaveBtn) cgAgentSaveBtn.addEventListener('click', saveCgAgent);
  if(cgAgentCopyBtn) cgAgentCopyBtn.addEventListener('click', copyCgAgentPrompt);
  if(cgAgentHistoryToggle){
    cgAgentHistoryToggle.addEventListener('click', function(){
      var list = document.getElementById('cgAgentHistoryList');
      if(!list) return;
      var isOpen = list.style.display !== 'none';
      list.style.display = isOpen ? 'none' : 'block';
      cgAgentHistoryToggle.classList.toggle('open', !isOpen);
    });
  }
  var cgAgentHistoryList = document.getElementById('cgAgentHistoryList');
  if(cgAgentHistoryList){
    cgAgentHistoryList.addEventListener('click', function(e){
      var item = e.target.closest('.agent-history-item');
      if(!item || !cgAgentData) return;
      var idx = parseInt(item.getAttribute('data-idx'), 10);
      var history = cgAgentData.versionHistory || [];
      if(!history[idx]) return;
      var h = history[idx];
      var display = document.getElementById('cgAgentPromptDisplay');
      if(display){
        display.textContent = h.prompt || '';
        display.style.borderColor = '#7B61FF';
        setTimeout(function(){ display.style.borderColor = ''; }, 1500);
      }
    });
  }

  /* ---------- Generic Panel Edit Mode ---------- */
  // For panels other than unified-report, toggle contentEditable on text elements
  document.querySelectorAll('.ws-panel-toolbar .edit-toggle-btn[data-edit-target]').forEach(function(btn){
    if(btn.id === 'editToggleBtn') return; // skip unified-report's own button
    btn.addEventListener('click', function(){
      var targetId = btn.getAttribute('data-edit-target');
      var panel = document.getElementById(targetId);
      if(!panel) return;
      var isActive = panel.classList.toggle('edit-mode');
      var lang = document.documentElement.getAttribute('data-lang') || 'zh';
      if(isActive){
        btn.textContent = lang === 'zh' ? '完成' : 'Done';
        btn.classList.add('edit-active');
        // Make text elements editable
        panel.querySelectorAll('h2:not(.section-title-lg), h3, h4, p, span.bc-info-value, span.ring-pct, span.ps-num, span.cs-num, span.ss-num, span.ts-num, span.bps-num').forEach(function(el){
          // Skip elements inside buttons or toolbars
          if(el.closest('.ws-panel-toolbar')) return;
          if(el.closest('.seg-btn')) return;
          el.setAttribute('contenteditable', 'true');
          el.style.cursor = 'text';
          el.style.outline = 'none';
          el.addEventListener('focus', function(){el.style.outline='2px solid var(--accent)';el.style.outlineOffset='2px';});
          el.addEventListener('blur', function(){el.style.outline='';});
        });
      } else {
        btn.textContent = lang === 'zh' ? '编辑' : 'Edit';
        btn.classList.remove('edit-active');
        panel.querySelectorAll('[contenteditable="true"]').forEach(function(el){
          el.removeAttribute('contenteditable');
          el.style.cursor = '';
          el.style.outline = '';
        });
      }
    });
  });

  /* ---------- Month Archive Feature ---------- */
  /* ================================================================
     Report Months — 日报月份独立存储（reportHistory[YYYY-MM]）
     - 每个月份独立保存在 reportHistory[YYYY-MM].streamers，互不影响
     - 顶层 streamers 仅作为当前选中月份的镜像（兼容旧逻辑与其他模块）
     - editable !== false 的月份可编辑；旧版历史归档无 editable 字段 → 只读
     ================================================================ */
  var currentViewMonth = ''; // 当前选中的月份键 YYYY-MM
  var monthSelector = document.getElementById('monthSelector');
  var archiveBadge = document.getElementById('archiveBadge');

  function reportPad2(n){ return (n < 10 ? '0' : '') + n; }
  function reportValidKey(k){ return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(k || '')); }
  function reportKeyOf(y, m){ return y + '-' + reportPad2(m); }
  function reportParseKey(k){
    if(!reportValidKey(k)) return null;
    return { year: parseInt(String(k).slice(0, 4), 10), month: parseInt(String(k).slice(5, 7), 10) };
  }
  function reportLabel(k, l){
    var p = reportParseKey(k);
    if(!p) return String(k || '');
    var lg = l || lang;
    return lg === 'zh' ? (p.year + '年' + p.month + '月') : String(k);
  }
  function reportPrevKeyOf(y, m){ m = m - 1; if(m < 1){ m = 12; y--; } return reportKeyOf(y, m); }
  function reportShiftKey(k, delta){
    var p = reportParseKey(k);
    if(!p) return '';
    var d = new Date(p.year, p.month - 1 + delta, 1);
    return reportKeyOf(d.getFullYear(), d.getMonth() + 1);
  }
  function reportTodayKey(){ var d = new Date(); return reportKeyOf(d.getFullYear(), d.getMonth() + 1); }
  function reportTodayStr(){ var d = new Date(); return d.getFullYear() + '-' + reportPad2(d.getMonth() + 1) + '-' + reportPad2(d.getDate()); }
  function reportDeepCopy(x){ try{ return JSON.parse(JSON.stringify(x)); }catch(e){ return x; } }

  function reportHistory(){
    var data = window.__vingData || {};
    if(!data.reportHistory || typeof data.reportHistory !== 'object') data.reportHistory = {};
    return data.reportHistory;
  }
  function reportMonths(){
    var h = reportHistory();
    return Object.keys(h).filter(function(k){
      return reportValidKey(k) && h[k] && typeof h[k] === 'object' && h[k].streamers && typeof h[k].streamers === 'object';
    }).sort().reverse();
  }
  function reportEntryOf(key){
    if(!reportValidKey(key)) return null;
    var e = reportHistory()[key];
    return (e && typeof e === 'object' && e.streamers) ? e : null;
  }
  function reportSelectedEditable(){
    var e = reportEntryOf(currentViewMonth);
    return !!(e && e.editable === true);
  }
  function reportStreamerNames(s){
    var out = [];
    Object.keys(s || {}).forEach(function(k){
      var v = s[k];
      if(v && typeof v.name === 'string' && v.name) out.push(v.name);
    });
    return out;
  }
  function reportStreamerSummary(s){
    var out = [];
    Object.keys(s || {}).forEach(function(k){
      var v = s[k];
      if(v && typeof v.name === 'string' && v.name) out.push({ name: v.name, shoot: Number(v.shoot) || 0, edit: Number(v.edit) || 0 });
    });
    return out;
  }
  function reportZeroedStreamers(src){
    var out = {};
    Object.keys(src || {}).forEach(function(k){
      var v = src[k];
      if(!v || typeof v.name !== 'string' || !v.name) return;
      out[k] = { name: v.name, shoot: 0, edit: 0 };
    });
    return out;
  }
  function reportCopyStreamers(src, keepCounts){
    var out = {};
    Object.keys(src || {}).forEach(function(k){
      var v = src[k];
      if(!v || typeof v.name !== 'string' || !v.name) return;
      out[k] = keepCounts
        ? { name: v.name, shoot: Math.max(0, Math.floor(Number(v.shoot) || 0)), edit: Math.max(0, Math.floor(Number(v.edit) || 0)) }
        : { name: v.name, shoot: 0, edit: 0 };
    });
    return out;
  }
  // 新建月份时的继承来源：上个月优先，其次更早的最近月份
  function reportInheritSource(key){
    var p = reportParseKey(key);
    if(!p) return null;
    var prev = reportPrevKeyOf(p.year, p.month);
    if(reportEntryOf(prev)) return { key: prev, streamers: reportEntryOf(prev).streamers };
    var earlier = reportMonths().filter(function(k){ return k < key; });
    for(var i = 0; i < earlier.length; i++){
      var e = reportEntryOf(earlier[i]);
      if(e) return { key: earlier[i], streamers: e.streamers };
    }
    return null;
  }
  function reportPersistView(){
    try{ if(currentViewMonth) localStorage.setItem('ving-report-view-month', currentViewMonth); }catch(e){}
  }
  function reportPickDefaultMonth(){
    var months = reportMonths();
    if(!months.length) return '';
    var saved = '';
    try{ saved = localStorage.getItem('ving-report-view-month') || ''; }catch(e){}
    if(saved && months.indexOf(saved) >= 0) return saved;
    var today = reportTodayKey();
    if(months.indexOf(today) >= 0) return today;
    return months[0];
  }

  // 旧数据迁移：把旧版顶层实时 streamers 归入某个月份（只执行一次）
  function reportEnsureModel(){
    var data = window.__vingData;
    if(!data) return false;
    if(!data.reportHistory || typeof data.reportHistory !== 'object') data.reportHistory = {};
    var hist = data.reportHistory;
    var changed = false;
    if(!data.reportMonthsInit){
      var live = data.streamers || {};
      if(Object.keys(live).length){
        var t = new Date();
        var y = t.getFullYear(), m = t.getMonth() + 1;
        // 月初 3 天内旧实时数据视为上个月的数据（如 1 月 1 日打开时的 12 月数据）
        if(t.getDate() <= 3){ m = m - 1; if(m < 1){ m = 12; y--; } }
        var key = reportKeyOf(y, m);
        if(!hist[key]){
          hist[key] = {
            streamers: reportCopyStreamers(live, true),
            editable: true,
            migrated: true,
            createdAt: new Date().toISOString(),
            updatedAt: data.lastUpdated || new Date().toISOString()
          };
        }
      }
      data.reportMonthsInit = true;
      changed = true;
    }
    return changed;
  }

  // 把当前选中的月份渲染到界面（数据源 = reportHistory[currentViewMonth]）
  function reportRenderSelectedMonth(){
    var data = window.__vingData || (window.__vingData = {});
    if(!reportEntryOf(currentViewMonth)){
      currentViewMonth = reportPickDefaultMonth();
    }
    var entry = reportEntryOf(currentViewMonth);
    if(entry){
      streamerData = entry.streamers;
      data.streamers = streamerData; // 顶层镜像选中月份，兼容旧逻辑
      var editable = entry.editable === true;
      if(editToggleBtn) editToggleBtn.style.display = editable ? '' : 'none';
      if(!editable && editModeActive){
        editModeActive = false;
        if(unifiedPanel) unifiedPanel.classList.remove('edit-mode');
        if(editToggleBtn){
          editToggleBtn.textContent = lang === 'zh' ? '编辑模式' : 'Edit Mode';
          editToggleBtn.classList.remove('edit-active');
        }
      }
    } else {
      // 没有任何月份（空数据）：沿用顶层 streamers，不创建假月份
      streamerData = data.streamers || streamerData || {};
    }
    if(unifiedPanel){
      initStreamerData();
      initSubpageStreamers();
      refreshAllVisuals(streamerData);
      try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(streamerData)); }catch(e){}
    }
    initMonthSelector();
    _updateArchiveBadge();
    reportPersistView();
    if(typeof updateUnifiedReportDate === 'function') updateUnifiedReportDate();
  }

  // AI 工具修改某个月份后：写回该月份并同步云端/界面
  function aiReportAfterMonthChange(targetKey){
    var data = window.__vingData;
    if(data){
      var entry = reportEntryOf(targetKey);
      if(entry){
        if(targetKey === currentViewMonth) entry.streamers = streamerData;
        entry.updatedAt = new Date().toISOString();
      }
      data.streamers = streamerData;
      data.lastUpdated = new Date().toISOString();
      if(typeof ghSave === 'function') ghSave(data);
    }
    if(targetKey === currentViewMonth && unifiedPanel){
      refreshAllVisuals(streamerData);
      try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(streamerData)); }catch(e){}
    }
    aiUpdateUndoButton();
  }

  // Initialize month selector options from reportHistory
  function initMonthSelector(){
    if(!monthSelector || !unifiedPanel) return;
    var months = reportMonths();
    while(monthSelector.options.length){
      monthSelector.remove(0);
    }
    if(!months.length){
      var emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = lang === 'zh' ? '暂无月份' : 'No months';
      monthSelector.appendChild(emptyOpt);
    } else {
      months.forEach(function(m){
        var opt = document.createElement('option');
        opt.value = m;
        opt.textContent = reportLabel(m);
        opt.setAttribute('data-cn', reportLabel(m, 'zh'));
        opt.setAttribute('data-en', m);
        monthSelector.appendChild(opt);
      });
      if(months.indexOf(currentViewMonth) < 0) currentViewMonth = months[0];
      monthSelector.value = currentViewMonth;
    }
    _updateArchiveBadge();
  }

  function _updateArchiveBadge(){
    if(!archiveBadge) return;
    var e = reportEntryOf(currentViewMonth);
    if(e && e.editable !== true){
      archiveBadge.style.display = '';
      archiveBadge.textContent = lang === 'zh' ? '历史归档' : 'Archive';
    } else {
      archiveBadge.style.display = 'none';
    }
  }

  // Switch to a different month view
  function switchMonth(monthKey){
    if(!unifiedPanel) return false;
    if(monthKey === 'current') monthKey = reportPickDefaultMonth() || currentViewMonth;
    if(!reportEntryOf(monthKey)){
      if(monthSelector) monthSelector.value = currentViewMonth || '';
      return false;
    }
    currentViewMonth = monthKey;
    reportRenderSelectedMonth();
    if(window.__vingData){
      window.__vingData.lastUpdated = new Date().toISOString();
      if(typeof ghSave === 'function') ghSave(window.__vingData);
    }
    return true;
  }

  if(monthSelector && unifiedPanel){
    monthSelector.addEventListener('change', function(){
      switchMonth(monthSelector.value);
    });
  }

  // Streamer name editing in edit mode
  if(unifiedPanel){
    unifiedPanel.addEventListener('click', function(e){
      if(!editModeActive || !reportSelectedEditable()) return;
      var nameEl = e.target.closest('.streamer-info h4');
      if(!nameEl) return;
      if(nameEl.tagName === 'INPUT') return;

      var card = nameEl.closest('.streamer-card');
      if(!card) return;
      var pctEl = card.querySelector('.sr-pct');
      var key = pctEl ? pctEl.getAttribute('data-streamer') : null;
      if(!key || !streamerData[key]) return;

      // Replace h4 with input
      var currentName = nameEl.textContent.trim();
      var input = document.createElement('input');
      input.type = 'text';
      input.value = currentName;
      input.className = 'streamer-name-input';
      input.setAttribute('data-streamer', key);

      nameEl.style.display = 'none';
      nameEl.parentNode.insertBefore(input, nameEl);
      input.focus();
      input.select();

      function handleBlur(){
        var newName = input.value.trim();
        if(!newName) newName = currentName;
        // Update data
        if(streamerData[key]){
          streamerData[key].name = newName;
        }
        // Update all h4 elements with this streamer key
        document.querySelectorAll('.sr-pct[data-streamer="'+key+'"]').forEach(function(pct){
          var c = pct.closest('.streamer-card');
          if(c){
            var h = c.querySelector('.streamer-info h4');
            if(h) h.textContent = newName;
          }
        });
        // Restore h4
        input.remove();
        nameEl.style.display = '';
        nameEl.textContent = newName;
        // Save
        saveStreamersToGitHub();
      }

      input.addEventListener('blur', handleBlur);
      input.addEventListener('keydown', function(ev){
        if(ev.key === 'Enter'){
          input.blur();
        }
        if(ev.key === 'Escape'){
          input.value = currentName;
          input.blur();
        }
      });
    });
  }

  /* ---------- Kanban Board: Add / Edit / Delete Cards ---------- */
  (function(){
    var planPanel = document.getElementById('ws-panel-plan');
    if(!planPanel) return;

    // Add card: click + button shows inline form
    planPanel.querySelectorAll('.kanban-add-btn').forEach(function(btn){
      btn.addEventListener('click', function(){
        var colType = btn.getAttribute('data-col-target');
        var cardsContainer = planPanel.querySelector('[data-col-cards="'+colType+'"]');
        if(!cardsContainer) return;
        // Prevent duplicate forms
        if(cardsContainer.querySelector('.kanban-card-new')) return;

        // Hide empty placeholder
        var empty = cardsContainer.querySelector('.kanban-empty');
        if(empty) empty.style.display = 'none';

        var form = document.createElement('div');
        form.className = 'kanban-card-new';
        var lang = document.documentElement.getAttribute('data-lang') || 'zh';
        var titlePh = lang === 'zh' ? '任务标题' : 'Task title';
        var descPh = lang === 'zh' ? '任务描述（可选）' : 'Description (optional)';
        var deadPh = lang === 'zh' ? '截止日期 如9/20' : 'Due date e.g. 9/20';
        var confirmText = lang === 'zh' ? '确认' : 'Confirm';
        var cancelText = lang === 'zh' ? '取消' : 'Cancel';

        form.innerHTML =
          '<input type="text" class="kcn-title" placeholder="'+titlePh+'" maxlength="50">' +
          '<textarea class="kcn-desc" placeholder="'+descPh+'" rows="2" maxlength="100"></textarea>' +
          '<input type="text" class="kcn-deadline" placeholder="'+deadPh+'" maxlength="20">' +
          '<div class="kanban-card-new-actions">' +
            '<button class="kcn-cancel">'+cancelText+'</button>' +
            '<button class="kcn-confirm">'+confirmText+'</button>' +
          '</div>';
        cardsContainer.insertBefore(form, cardsContainer.firstChild);

        form.querySelector('.kcn-title').focus();

        // Confirm
        form.querySelector('.kcn-confirm').addEventListener('click', function(){
          var title = form.querySelector('.kcn-title').value.trim();
          var desc = form.querySelector('.kcn-desc').value.trim();
          var deadline = form.querySelector('.kcn-deadline').value.trim();
          if(!title){
            form.querySelector('.kcn-title').style.borderColor = '#FF3B30';
            return;
          }
          // Create card
          var card = createKanbanCard(colType, title, desc, deadline);
          cardsContainer.insertBefore(card, form.nextSibling);
          form.remove();
          updateColCount(colType);
          // Show empty if no cards
          checkEmpty(cardsContainer, colType);
          // Sync to GitHub
          saveKanbanToGitHub();
        });

        // Cancel
        form.querySelector('.kcn-cancel').addEventListener('click', function(){
          form.remove();
          checkEmpty(cardsContainer, colType);
        });

        // Enter to confirm on title
        form.querySelector('.kcn-title').addEventListener('keydown', function(e){
          if(e.key === 'Enter'){ e.preventDefault(); form.querySelector('.kcn-confirm').click(); }
        });
      });
    });

    // Column order for move buttons
    var colOrder = ['todo', 'wip', 'done'];

    // Create a kanban card element
    function createKanbanCard(colType, title, desc, deadline){
      var card = document.createElement('div');
      card.className = 'kanban-card';
      if(colType === 'done') card.className += ' kanban-card-done';
      card.setAttribute('data-priority','normal');
      card.setAttribute('data-col-type', colType);
      card.setAttribute('draggable', 'true');

      buildCardContent(card, colType, title, desc, deadline);
      attachCardEvents(card);
      return card;
    }

    // Build the inner HTML of a card based on column type
    function buildCardContent(card, colType, title, desc, deadline){
      var lang = document.documentElement.getAttribute('data-lang') || 'zh';
      var tagClass = colType === 'todo' ? 'kc-tag-bili' : (colType === 'wip' ? 'kc-tag-dy' : 'kc-tag-collab');
      var tagText;
      if(lang === 'en'){
        tagText = colType === 'todo' ? 'To Do' : (colType === 'wip' ? 'WIP' : 'Done');
      } else {
        tagText = colType === 'todo' ? '待办' : (colType === 'wip' ? '进行中' : '已完成');
      }

      // Unified action toolbar: move left, move right, delete
      var colIdx = colOrder.indexOf(colType);
      var leftDisabled = colIdx === 0 ? 'disabled' : '';
      var rightDisabled = colIdx === colOrder.length - 1 ? 'disabled' : '';
      var actionsBar = '<div class="kc-actions">' +
        '<button class="kc-action-btn kc-move-left" '+leftDisabled+' title="左移">◀</button>' +
        '<button class="kc-action-btn kc-move-right" '+rightDisabled+' title="右移">▶</button>' +
        '<button class="kc-action-btn kc-action-del kc-del-btn" title="删除">✕</button>' +
      '</div>';

      var tags = '<div class="kc-tags"><span class="kc-tag '+tagClass+'">'+tagText+'</span></div>';
      var titleHtml = '<h4 contenteditable="true">'+escapeHtml(title)+'</h4>';
      var descHtml = desc ? '<p contenteditable="true">'+escapeHtml(desc)+'</p>' :
        '<p contenteditable="true" data-placeholder="..." style="color:var(--text-tertiary);">...</p>';

      var footHtml = '<div class="kc-foot">';
      if(colType === 'done'){
        footHtml += '<span class="kc-check">✓</span><span class="kc-date" contenteditable="true">'+escapeHtml(deadline||'')+'</span>';
      } else {
        var dlDefault = (lang === 'en') ? 'Due' : '截止';
        footHtml += '<span class="kc-deadline" contenteditable="true">'+escapeHtml(deadline||dlDefault)+'</span>';
        if(colType === 'wip') footHtml += '<span class="kc-progress-bar"><span style="width:0%"></span></span>';
      }
      footHtml += '</div>';

      card.innerHTML = actionsBar + tags + titleHtml + descHtml + footHtml;
      card.setAttribute('data-col-type', colType);
      // Toggle done style
      if(colType === 'done') card.classList.add('kanban-card-done');
      else card.classList.remove('kanban-card-done');
    }

    // Attach event listeners to a card (move, delete, drag)
    // Reads column type from data-col-type attribute so it's always current
    function attachCardEvents(card){
      // Move left
      var leftBtn = card.querySelector('.kc-move-left');
      if(leftBtn){
        leftBtn.addEventListener('click', function(e){
          e.stopPropagation();
          var ct = card.getAttribute('data-col-type');
          var idx = colOrder.indexOf(ct);
          if(idx > 0) moveCardToCol(card, ct, colOrder[idx - 1]);
        });
      }
      // Move right
      var rightBtn = card.querySelector('.kc-move-right');
      if(rightBtn){
        rightBtn.addEventListener('click', function(e){
          e.stopPropagation();
          var ct = card.getAttribute('data-col-type');
          var idx = colOrder.indexOf(ct);
          if(idx < colOrder.length - 1) moveCardToCol(card, ct, colOrder[idx + 1]);
        });
      }
      // Delete
      card.querySelector('.kc-del-btn').addEventListener('click', function(e){
        e.stopPropagation();
        var ct = card.getAttribute('data-col-type');
        var cardsContainer = card.parentNode;
        card.remove();
        updateColCount(ct);
        checkEmpty(cardsContainer, ct);
        // Sync to GitHub
        saveKanbanToGitHub();
      });

      // Drag-and-drop
      card.addEventListener('dragstart', function(e){
        card.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', card.getAttribute('data-col-type'));
        draggedCard = card;
        draggedFromCol = card.getAttribute('data-col-type');
      });
      card.addEventListener('dragend', function(){
        card.classList.remove('dragging');
        planPanel.querySelectorAll('.kanban-col').forEach(function(c){
          c.classList.remove('drag-over');
        });
        draggedCard = null;
        draggedFromCol = null;
      });

      // Save to GitHub when inline editing (contenteditable) loses focus
      card.querySelectorAll('[contenteditable="true"]').forEach(function(el){
        el.addEventListener('blur', function(){
          saveKanbanToGitHub();
        });
      });
    }

    // Move a card from one column to another, updating its content and style
    function moveCardToCol(card, fromCol, toCol){
      if(fromCol === toCol) return;
      // Capture current editable content
      var titleEl = card.querySelector('h4[contenteditable]');
      var descEl = card.querySelector('p[contenteditable]');
      var deadlineEl = card.querySelector('.kc-deadline[contenteditable], .kc-date[contenteditable]');
      var title = titleEl ? titleEl.textContent.trim() : '';
      var desc = descEl ? descEl.textContent.trim() : '';
      // Ignore placeholder text
      if(desc === '...' || desc === '') desc = '';
      var deadline = deadlineEl ? deadlineEl.textContent.trim() : '';
      var dlDefault = (document.documentElement.getAttribute('data-lang') === 'en') ? 'Due' : '截止';
      if(deadline === dlDefault || deadline === '截止') deadline = '';

      // Remove from old column
      var oldContainer = card.parentNode;

      // Create a clean clone (cloneNode(false) = no children, no event listeners on the element itself)
      var newCard = card.cloneNode(false);
      newCard.classList.remove('dragging');

      oldContainer.removeChild(card);
      checkEmpty(oldContainer, fromCol);

      // Build content for new column on the clean clone
      buildCardContent(newCard, toCol, title, desc, deadline);
      attachCardEvents(newCard);

      // Add to new column
      var newContainer = planPanel.querySelector('[data-col-cards="'+toCol+'"]');
      if(newContainer){
        var empty = newContainer.querySelector('.kanban-empty');
        if(empty) empty.style.display = 'none';
        newContainer.insertBefore(newCard, newContainer.firstChild);
      }

      // Update counts for both columns
      updateColCount(fromCol);
      updateColCount(toCol);
      checkEmpty(oldContainer, fromCol);
      if(newContainer) checkEmpty(newContainer, toCol);
      // Sync to GitHub
      saveKanbanToGitHub();
    }

    // Drag-and-drop on columns
    var draggedCard = null;
    var draggedFromCol = null;
    planPanel.querySelectorAll('.kanban-col').forEach(function(col){
      var cardsContainer = col.querySelector('.kanban-cards');
      if(!cardsContainer) return;

      col.addEventListener('dragover', function(e){
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        col.classList.add('drag-over');
      });
      col.addEventListener('dragleave', function(e){
        // Only remove if leaving the column entirely
        if(!col.contains(e.relatedTarget)) col.classList.remove('drag-over');
      });
      col.addEventListener('drop', function(e){
        e.preventDefault();
        col.classList.remove('drag-over');
        if(!draggedCard || !draggedFromCol) return;
        var toCol = col.getAttribute('data-col');
        if(draggedFromCol === toCol) return;
        moveCardToCol(draggedCard, draggedFromCol, toCol);
      });
    });

    function escapeHtml(s){
      return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    function updateColCount(colType){
      var cardsContainer = planPanel.querySelector('[data-col-cards="'+colType+'"]');
      if(!cardsContainer) return;
      var count = cardsContainer.querySelectorAll('.kanban-card').length;
      var col = planPanel.querySelector('.kanban-col[data-col="'+colType+'"]');
      if(col){
        var countEl = col.querySelector('.col-count');
        if(countEl) countEl.textContent = count;
      }
      // Update progress stats
      var todoCount = planPanel.querySelectorAll('[data-col-cards="todo"] .kanban-card').length;
      var wipCount = planPanel.querySelectorAll('[data-col-cards="wip"] .kanban-card').length;
      var doneCount = planPanel.querySelectorAll('[data-col-cards="done"] .kanban-card').length;
      var total = todoCount + wipCount + doneCount;
      var psNums = planPanel.querySelectorAll('.plan-stat .ps-num');
      if(psNums.length >= 4){
        psNums[0].textContent = total;            // 本周任务
        psNums[1].textContent = doneCount;          // 已完成
        psNums[2].textContent = wipCount;           // 进行中
        psNums[3].textContent = todoCount;          // 待办
      }
      // Update ring
      var pct = total > 0 ? Math.round(doneCount / total * 100) : 0;
      var ringPct = planPanel.querySelector('.ring-pct');
      var ringFill = planPanel.querySelector('.ring-fill');
      if(ringPct) ringPct.textContent = pct + '%';
      if(ringFill){
        var circumference = 327;
        ringFill.setAttribute('stroke-dashoffset', circumference - (circumference * pct / 100));
      }
    }

    function checkEmpty(cardsContainer, colType){
      var cards = cardsContainer.querySelectorAll('.kanban-card').length;
      var form = cardsContainer.querySelector('.kanban-card-new');
      var empty = cardsContainer.querySelector('.kanban-empty');
      if(cards === 0 && !form){
        if(empty) empty.style.display = '';
      } else {
        if(empty) empty.style.display = 'none';
      }
    }

    /* ---- Kanban Sync to GitHub ---- */
    // Collect all kanban card data from DOM into a JSON-serializable object
    function collectKanbanData(){
      var result = { todo: [], wip: [], done: [] };
      ['todo','wip','done'].forEach(function(colType){
        var container = planPanel.querySelector('[data-col-cards="'+colType+'"]');
        if(!container) return;
        container.querySelectorAll('.kanban-card').forEach(function(card){
          var titleEl = card.querySelector('h4[contenteditable]');
          var descEl = card.querySelector('p[contenteditable]');
          var deadlineEl = card.querySelector('.kc-deadline[contenteditable], .kc-date[contenteditable]');
          var title = titleEl ? titleEl.textContent.trim() : '';
          var desc = descEl ? descEl.textContent.trim() : '';
          if(desc === '...') desc = '';
          var deadline = deadlineEl ? deadlineEl.textContent.trim() : '';
          var dlDefault = (document.documentElement.getAttribute('data-lang') === 'en') ? 'Due' : '截止';
          if(deadline === dlDefault || deadline === '截止') deadline = '';
          result[colType].push({ title: title, desc: desc, deadline: deadline });
        });
      });
      return result;
    }

    // Save kanban data to GitHub via the existing sync system
    var _kanbanSaveTimer = null;
    function saveKanbanToGitHub(){
      // Debounce: wait 800ms after last edit to avoid spamming the API
      if(_kanbanSaveTimer) clearTimeout(_kanbanSaveTimer);
      _kanbanSaveTimer = setTimeout(function(){
        if(window.__vingData){
          window.__vingData.kanbanTasks = collectKanbanData();
          window.__vingData.lastUpdated = new Date().toISOString();
          if(typeof ghSave === 'function'){
            ghSave(window.__vingData);
          }
        }
      }, 800);
    }

    // Render kanban cards from data (used on page load and auto-refresh)
    function renderKanbanFromData(kanbanData){
      if(!kanbanData || !planPanel) return;
      ['todo','wip','done'].forEach(function(colType){
        var container = planPanel.querySelector('[data-col-cards="'+colType+'"]');
        if(!container) return;
        // Remove existing cards (but not the form or empty placeholder)
        container.querySelectorAll('.kanban-card').forEach(function(c){ c.remove(); });
        var tasks = kanbanData[colType] || [];
        tasks.forEach(function(task){
          var card = createKanbanCard(colType, task.title || '', task.desc || '', task.deadline || '');
          container.insertBefore(card, container.firstChild);
        });
        // Update count and empty state
        updateColCount(colType);
        checkEmpty(container, colType);
      });
    }

    // Expose render function globally for the sync system
    window.__renderKanbanFromData = renderKanbanFromData;
  })();

  // Click on sr-pct to edit
  if(unifiedPanel){
    unifiedPanel.addEventListener('click', function(e){
      if(!editModeActive || !reportSelectedEditable()) return;
      var numEl = e.target.closest('.sr-pct');
      if(!numEl) return;
      if(numEl.tagName === 'INPUT') return;

      var key = numEl.getAttribute('data-streamer');
      var field = numEl.getAttribute('data-field');
      if(!key || !field) return;

      // Replace span with input
      var currentVal = numEl.textContent.trim();
      var input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.value = currentVal;
      input.className = 'sr-num-input';
      input.setAttribute('data-streamer', key);
      input.setAttribute('data-field', field);

      numEl.style.display = 'none';
      numEl.parentNode.insertBefore(input, numEl.nextSibling);
      input.focus();
      input.select();

      // Handle input blur
      function handleBlur(){
        var newVal = parseInt(input.value, 10);
        if(isNaN(newVal) || newVal < 0) newVal = 0;
        // Update data
        if(streamerData[key]){
          streamerData[key][field] = newVal;
        }
        // Restore span
        input.remove();
        numEl.style.display = '';
        // Refresh visuals (includes sub-page sync)
        refreshAllVisuals(streamerData);
        // Real-time save to GitHub (debounced)
        saveStreamersToGitHub();
      }

      input.addEventListener('blur', handleBlur);
      input.addEventListener('keydown', function(ev){
        if(ev.key === 'Enter'){
          input.blur();
        }
        if(ev.key === 'Escape'){
          input.value = currentVal;
          input.blur();
        }
      });
    });
  }

  /* ---------- Console Panel: Instruction Template & Operation Log ---------- */
  var consoleTemplateBox = document.getElementById('consoleTemplateBox');
  var consoleLogList = document.getElementById('consoleLogList');
  var consoleLogCount = document.getElementById('consoleLogCount');
  var consoleLastSync = document.getElementById('consoleLastSync');
  var consoleCopyBtn = document.getElementById('consoleCopyBtn');

  var CONSOLE_TEMPLATE = '【微影 V-ing 跨 AI 会话指令模版 v4.5】\
'
    + '我的网站数据存储在 Cloudflare D1 数据库中，请帮我拉取最新数据并继续工作。\
'
    + '\
'
    + '【项目信息】\
'
    + '仓库地址：V-ing7/v-ing-site（仅存网站代码）\
'
    + '分支：main\
'
    + '数据存储：Cloudflare D1 数据库（SQLite）\
'
    + '网站地址：https://v-ing-site.pages.dev\
'
    + 'GitHub Pages：https://V-ing7.github.io/v-ing-site/\
'
    + '\
'
    + '【API 接口】\
'
    + 'Pages Function API 地址：https://v-ing-site.pages.dev/api/\
'
    + '读取数据：GET https://v-ing-site.pages.dev/api/v-ing-data （无需密码）\
'
    + '修改数据：PUT https://v-ing-site.pages.dev/api/v-ing-data （需密码）\
'
    + '触发部署：POST https://v-ing-site.pages.dev/api/v-ing-deploy （需密码）\
'
    + '校验密码：POST https://v-ing-site.pages.dev/api/v-ing-verify （需密码，仅返回 ok）\
'
    + '健康检查：GET https://v-ing-site.pages.dev/api/v-ing-health\
'
    + '\
'
    + '【安全机制】\
'
    + '读取数据无需密码，任何人可查看\
'
    + '修改数据需要密码，请向我询问密码后再操作\
'
    + '密码提示：个人英文名\
'
    + '\
'
    + '【修改规范】\
'
    + '- 术语约定：用户提到「app」= 修改 app.js；提到「网站」= 修改网站文件（index.html、style.css 等）\
'
    + '- 修改 app.js（应用逻辑 / 本指令模版）时，不要修改网站文件（index.html、style.css 等）\
'
    + '- 修改网站文件时，必须同步修改 app.js 中对应的逻辑\
'
    + '- 本指令模版的更新属于 app 修改，仅更新 app.js 中的 CONSOLE_TEMPLATE\
'
    + '\
'
    + '【自动部署机制 v4.3】\
'
    + '1. 推送代码到 GitHub main 分支后，GitHub Actions 自动同时部署到两个平台：\
'
    + '   - GitHub Pages（https://V-ing7.github.io/v-ing-site/）\
'
    + '   - Cloudflare Pages（https://v-ing-site.pages.dev）\
'
    + '2. 浏览器编辑保存时通过 Pages Function API 写入 Cloudflare D1 数据库\
'
    + '3. 页面加载时从 D1 数据库读取数据，返回 { data, source: "d1" }\
'
    + '4. 每 30 秒自动刷新检查远端是否有新数据（仅当远端时间戳 > 本地时）\
'
    + '5. 保存后 90 秒内跳过自动刷新，防止旧 CDN 缓存覆盖新数据\
'
    + '6. 点击导航栏同步徽章可手动强制同步\
'
    + '\
'
    + '【操作步骤】\
'
    + '1. 用 Pages Function API 读取数据（GET https://v-ing-site.pages.dev/api/v-ing-data）\
'
    + '2. 返回 JSON 格式 { data, source }，直接使用 data 字段\
'
    + '3. 了解当前数据状态后按我的要求修改\
'
    + '4. 修改后用 Pages Function API PUT 回写：\
'
    + '   PUT https://v-ing-site.pages.dev/api/v-ing-data\
'
    + '   Headers: { X-Password: <密码>, Content-Type: application/json }\
'
    + '   Body: { data: <修改后的完整JSON> }\
'
    + '5. PUT 成功后数据立即生效，无需 SHA\
'
    + '\
'
    + '【注意事项】\
'
    + '- 修改数据前必须向我询问密码，我不会在指令模版中提供密码\
'
    + '- 密码提示：个人英文名\
'
    + '- data.json 中的中文字符必须用 UTF-8 编码，不能乱码\
'
    + '- operationLog 记录每次重要操作，格式：{date, time, action, status}\
'
    + '- instructionTemplate 区域包含项目元信息，保持最新';

  // Render console panel from GitHub data
  function renderConsolePanel(ghData){
    // Template box
    if(consoleTemplateBox){
      consoleTemplateBox.textContent = CONSOLE_TEMPLATE;
    }
    // Last sync time
    if(consoleLastSync && ghData.lastUpdated){
      var d = new Date(ghData.lastUpdated);
      consoleLastSync.textContent = d.toLocaleString('zh-CN');
    }
    // Operation log
    if(consoleLogList && ghData.operationLog){
      var logs = ghData.operationLog;
      if(consoleLogCount) consoleLogCount.textContent = logs.length + ' 条';
      if(logs.length === 0){
        consoleLogList.innerHTML = '<div class="console-log-empty">暂无操作记录</div>';
      } else {
        // SECURITY FIX v6.0: escapeHtml all data fields — this is stored XSS sink.
        // attacker who knows the server password can inject <img onerror=...>
        // into operationLog.action → executes for every visitor to workspace.
        consoleLogList.innerHTML = logs.map(function(log){
          return '<div class="console-log-item">'
            + '<div class="console-log-dot"></div>'
            + '<div class="console-log-body">'
            + '<div class="console-log-meta">' + escapeHtml(log.date + ' ' + log.time) + '</div>'
            + '<div class="console-log-text">' + escapeHtml(log.action || '') + '</div>'
            + '</div></div>';
        }).join('');
      }
    }
  }

  // Copy template button
  if(consoleCopyBtn){
    consoleCopyBtn.addEventListener('click', function(){
      if(consoleTemplateBox){
        var text = consoleTemplateBox.textContent;
        if(navigator.clipboard){
          navigator.clipboard.writeText(text).then(function(){
            consoleCopyBtn.textContent = lang === 'zh' ? '已复制' : 'Copied';
            consoleCopyBtn.classList.add('copied');
            setTimeout(function(){
              consoleCopyBtn.textContent = lang === 'zh' ? '复制模版' : 'Copy Template';
              consoleCopyBtn.classList.remove('copied');
            }, 2000);
          });
        } else {
          // Fallback
          var ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          consoleCopyBtn.textContent = lang === 'zh' ? '已复制' : 'Copied';
          consoleCopyBtn.classList.add('copied');
          setTimeout(function(){
            consoleCopyBtn.textContent = lang === 'zh' ? '复制模版' : 'Copy Template';
            consoleCopyBtn.classList.remove('copied');
          }, 2000);
        }
      }
    });
  }

  // Render console when switching to console tab
  // (Already handled in switchWsTab via wsPanels, but we need to trigger render)
  var origSwitchWsTab = switchWsTab;
  switchWsTab = function(tab){
    origSwitchWsTab(tab);
    if(tab === 'console' && window.__vingData){
      renderConsolePanel(window.__vingData);
    }
  };

  /* ---------- Manual Force Sync ---------- */
  // Expose sync function globally for the sync button
  window.__vingSync = function(){
    if(_saveInProgress){
      _log('Save in progress, cannot sync now');
      return;
    }

    var inEditMode = editModeActive || subpageEditMode;

    // If in edit mode and there's pending new data, ask user if they want to apply
    if(inEditMode && _hasNewDataPending){
      var apply = confirm(lang === 'zh' 
        ? '检测到有新数据更新。是否立即应用？（当前编辑的内容会被保存）'
        : 'New data available. Apply now? (Your current edits will be saved)');
      if(apply){
        // Save current edits first, then load new data
        if(editModeActive){
          saveReportData(streamerData);
        } else {
          saveStreamersToGitHub();
        }
        _hasNewDataPending = false;
        // Wait a bit for save to start, then load
        setTimeout(function(){
          ghLoad().then(function(){
            _log('✓ Manual sync complete');
          }).catch(function(){
            setSyncStatus('error');
          });
        }, 2000);
      }
      return;
    }

    // If in edit mode but no pending data, just check for updates
    if(inEditMode){
      _log('Manual sync in edit mode — checking for updates (will notify if found)');
      ghLoad({ background: true }).then(function(){
        if(_hasNewDataPending){
          _log('New data found — click sync badge to apply');
        } else {
          _log('✓ Already up to date');
        }
      }).catch(function(){
        setSyncStatus('error');
      });
      return;
    }

    // Normal mode: full foreground sync
    _log('Manual sync triggered');
    ghLoad().then(function(){
      _log('✓ Manual sync complete');
    }).catch(function(err){
      setSyncStatus('error');
    });
  };

  // Bind sync button click
  var syncBtn = document.getElementById('syncStatusBadge');
  if(syncBtn){
    syncBtn.style.cursor = 'pointer';
    syncBtn.addEventListener('click', function(){
      window.__vingSync();
    });
  }

  /* ---------- Init ---------- */
  setupReveal();
  restoreViewOnLoad();

  // Trigger initial reveals after a short delay (for loader)
  setTimeout(function(){
    checkReveals();
  },800);

  /* ---------- QR Code: dynamic color with QRCodeStyling (transparent bg) ---------- */
  var _qrInstance=null;
  var _qrData='https://v-ing-site.pages.dev';
  var _qrReady=false;

  function getQRColor(){
    var theme=document.documentElement.getAttribute('data-theme');
    return theme==='dark' ? '#ffdcb4' : '#3a3835';
  }

  function buildQROptions(){
    var dotColor=getQRColor();
    return {
      width:240,height:240,type:'canvas',
      data:_qrData,
      dotsOptions:{type:'rounded',color:dotColor},
      backgroundOptions:{color:'rgba(0,0,0,0)'},
      cornersSquareOptions:{type:'extra-rounded',color:dotColor},
      cornersDotOptions:{type:'dot',color:dotColor},
      qrOptions:{errorCorrectionLevel:'M'}
    };
  }

  function initCustomQR(){
    var container=document.getElementById('bcQRCode');
    if(!container)return;
    if(_qrReady)return;
    container.innerHTML='';

    if(typeof QRCodeStyling!=='undefined'){
      try{
        _qrInstance=new QRCodeStyling(buildQROptions());
        _qrInstance.append(container);
        _qrReady=true;
        return;
      }catch(e){
        console.warn('[V-ing] QRCodeStyling failed',e);
      }
    }
    // Retry after 500ms if library not yet loaded
    if(!_qrReady){
      setTimeout(initCustomQR,500);
    }
  }

  // Ve card (cinema ticket) QR — gold on white, encodes V-ing site
  var _veQRInstance=null,_veQRReady=false;
  function initVeCardQR(){
    var container=document.getElementById('veCardQR');
    if(!container)return;
    if(_veQRReady)return;
    container.innerHTML='';
    if(typeof QRCodeStyling!=='undefined'){
      try{
        _veQRInstance=new QRCodeStyling({
          width:200,height:200,type:'canvas',
          data:_qrData,
          dotsOptions:{type:'rounded',color:'#8a6a3a'},
          backgroundOptions:{color:'#ffffff'},
          cornersSquareOptions:{type:'extra-rounded',color:'#8a6a3a'},
          cornersDotOptions:{type:'dot',color:'#8a6a3a'},
          qrOptions:{errorCorrectionLevel:'M'}
        });
        _veQRInstance.append(container);
        _veQRReady=true;
        return;
      }catch(e){
        console.warn('[V-ing] Ve card QR failed',e);
      }
    }
    if(!_veQRReady){setTimeout(initVeCardQR,500);}
  }

  function updateQRTheme(){
    if(!_qrReady||!_qrInstance){
      setTimeout(updateQRTheme,200);
      return;
    }
    var container=document.getElementById('bcQRCode');
    if(!container)return;
    var dotColor=getQRColor();
    try{
      _qrInstance.update({
        dotsOptions:{type:'rounded',color:dotColor},
        backgroundOptions:{color:'rgba(0,0,0,0)'},
        cornersSquareOptions:{type:'extra-rounded',color:dotColor},
        cornersDotOptions:{type:'dot',color:dotColor}
      });
    }catch(e){
      console.warn('[V-ing] QR update failed, re-creating',e);
      container.innerHTML='';
      _qrInstance=new QRCodeStyling(buildQROptions());
      _qrInstance.append(container);
    }
  }

  window.addEventListener('load',function(){
    setTimeout(initCustomQR,500);
  });

  /* ================================================================
     Cinema Hero — 影视风格首页标题
     ================================================================ */
  function initCinemaHero(){
    // Dust particles
    var dust = document.getElementById('cinemaDust');
    if(!dust) return;
    for(var i=0;i<35;i++){
      var s=document.createElement('span');
      s.style.left=Math.random()*100+'%';
      s.style.animationDuration=(7+Math.random()*15)+'s';
      s.style.animationDelay=Math.random()*12+'s';
      var sz=1+Math.random()*2.5;
      s.style.width=sz+'px';
      s.style.height=sz+'px';
      s.style.opacity=.15+Math.random()*.4;
      dust.appendChild(s);
    }

    // Timecode
    var tc=document.getElementById('cinemaTc');
    if(tc){
      var frames=0;
      setInterval(function(){
        frames++;
        var f=frames%24;
        var s=Math.floor(frames/24)%60;
        var m=Math.floor(frames/1440)%60;
        var h=Math.floor(frames/86400);
        tc.textContent=
          String(h).padStart(2,'0')+':'+
          String(m).padStart(2,'0')+':'+
          String(s).padStart(2,'0')+':'+
          String(f).padStart(2,'0');
      },42);
    }

    // Scroll-driven transition
    var ticking=false;
    function updateScroll(){
      var scrollY=window.scrollY||window.pageYOffset;
      var vh=window.innerHeight;
      var progress=Math.min(scrollY/vh,1);
      // Ease out cubic
      var eased=1-Math.pow(1-progress,3);
      document.documentElement.style.setProperty('--cinema-scroll-progress',eased);
      ticking=false;
    }
    function onScroll(){
      if(!ticking){
        requestAnimationFrame(updateScroll);
        ticking=true;
      }
    }
    window.addEventListener('scroll',onScroll,{passive:true});
    window.addEventListener('resize',onScroll,{passive:true});
    updateScroll();
  }

  if(document.readyState==='loading'){
    document.addEventListener('DOMContentLoaded',initCinemaHero);
  }else{
    initCinemaHero();
  }

  // Expose save function and sync status for storyboard module
  window.__ghSave = ghSave;
  // 影视创作心智图专用同步检查：直接拉取云端 mindmap，
  // 不经过全局 ghLoad 的 lastUpdated / 编辑模式判断，确保实时生效
  window.__ghCheckNow = function(){
    if(!_isOnline || _saveInProgress || document.hidden) return;
    fetchWithTimeout(WORKER_API + '/api/v-ing-data?t=' + Date.now(), {}, 6000)
      .then(function(res){ return res.ok ? res.json() : null; })
      .then(function(json){
        var mm = json && json.data && json.data.mindmap;
        if(mm && typeof window.__renderMindmap === 'function'){
          window.__renderMindmap(mm);
        }
      })
      .catch(function(){});
  };
  try{ Object.defineProperty(window,'__ghSyncStatus',{get:function(){return ghSyncStatus;}}); }catch(e){ window.__ghSyncStatus = ghSyncStatus; }

  /* ===== 久坐提醒（仅工作台） ===== */
  (function(){
    var KEY_EN='vg_sedentary_enabled', KEY_IV='vg_sedentary_interval';
    function cfg(){
      var en = localStorage.getItem(KEY_EN);
      var iv = parseInt(localStorage.getItem(KEY_IV),10);
      if(!(iv>=1 && iv<=180)) iv = 30;
      return { enabled: en!=='0', minutes: iv };
    }
    var start=0, overrideSec=0, shown=false, alarmTimer=null, audioCtx=null;
    function el(){ return document.getElementById('sedentaryToast'); }
    function wsActive(){ var v=document.getElementById('view-workspace'); return !!(v && v.classList.contains('view-active')); }
    function ensureAudio(){
      try{
        if(!audioCtx){ audioCtx = new (window.AudioContext||window.webkitAudioContext)(); }
        if(audioCtx && audioCtx.state==='suspended'){ audioCtx.resume(); }
      }catch(e){}
      return audioCtx;
    }
    ['pointerdown','keydown','touchstart','click'].forEach(function(ev){
      window.addEventListener(ev, function(){ ensureAudio(); }, {once:true, passive:true});
    });
    function ping(freq, when, dur){
      var ac=ensureAudio(); if(!ac) return;
      try{
        var t=ac.currentTime + (when||0);
        var o=ac.createOscillator(), g=ac.createGain();
        o.type='triangle'; o.frequency.setValueAtTime(freq, t);
        o.connect(g); g.connect(ac.destination);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.22, t+0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t+dur);
        o.start(t); o.stop(t+dur+0.03);
      }catch(e){}
    }
    function buzz(){ try{ if(navigator.vibrate) navigator.vibrate([300,120,300]); }catch(e){} }
    function startAlarm(){
      ensureAudio(); stopAlarm();
      var end = Date.now()+20000;
      function cycle(){
        if(!shown || Date.now()>end){ stopAlarm(); return; }
        ping(880,0,0.14); ping(1174,0.18,0.14); ping(880,0.36,0.14);
        buzz();
      }
      cycle();
      alarmTimer = setInterval(cycle, 1600);
    }
    function stopAlarm(){ if(alarmTimer){ clearInterval(alarmTimer); alarmTimer=null; } }
    function show(){ var t=el(); if(!t) return; shown=true; t.classList.add('show'); startAlarm(); }
    function hide(){ var t=el(); if(t) t.classList.remove('show'); shown=false; stopAlarm(); }
    window.__sedentaryTest = function(){ show(); };
    function bind(){
      var d=document.getElementById('sedentaryDismiss');
      var s=document.getElementById('sedentarySnooze');
      var tb=document.getElementById('sedentaryTest');
      if(d) d.addEventListener('click', function(){ hide(); start=Date.now(); overrideSec=0; });
      if(s) s.addEventListener('click', function(){ hide(); start=Date.now(); overrideSec=600; });
      if(tb) tb.addEventListener('click', function(){ show(); });
      var en=document.getElementById('sedentaryEnable');
      var iv=document.getElementById('sedentaryInterval');
      if(en){
        en.checked = cfg().enabled;
        en.addEventListener('change', function(){ localStorage.setItem(KEY_EN, en.checked?'1':'0'); if(en.checked){ start=Date.now(); } else { hide(); start=0; } overrideSec=0; });
      }
      if(iv){
        iv.value = String(cfg().minutes);
        iv.addEventListener('change', function(){
          var m = parseInt(iv.value,10);
          if(!(m>=1 && m<=180)) m = 30;
          iv.value = String(m);
          localStorage.setItem(KEY_IV, String(m)); start=Date.now(); overrideSec=0;
        });
      }
    }
    if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', bind);
    else bind();
    setInterval(function(){
      var now=Date.now();
      var c=cfg();
      var act=wsActive();
      if(!c.enabled || !act){ start=0; if(!c.enabled && shown) hide(); return; }
      if(!start){ start=now; }
      if(shown){ return; }
      var targetSec = overrideSec ? overrideSec : c.minutes*60;
      if((now-start)/1000 >= targetSec){ show(); }
    }, 1000);
  })();



})();

/* ================================================================
   Storyboard Table Module (Multi-Project v2)
   ================================================================ */
(function(){
  'use strict';

  var SHOT_SIZES = [
    {value:'',label:{cn:'选择景别',en:'Select'}},
    {value:'远景',label:{cn:'远景',en:'Wide'}},
    {value:'全景',label:{cn:'全景',en:'Full'}},
    {value:'中景',label:{cn:'中景',en:'Medium'}},
    {value:'近景',label:{cn:'近景',en:'Close-up'}},
    {value:'特写',label:{cn:'特写',en:'Extreme CU'}},
    {value:'大特写',label:{cn:'大特写',en:'Macro'}},
    {value:'航拍',label:{cn:'航拍',en:'Aerial'}}
  ];

  var MOVEMENTS = [
    {value:'',label:{cn:'选择运镜',en:'Select'}},
    {value:'固定',label:{cn:'固定',en:'Static'}},
    {value:'推',label:{cn:'推',en:'Push in'}},
    {value:'拉',label:{cn:'拉',en:'Pull out'}},
    {value:'摇',label:{cn:'摇',en:'Pan'}},
    {value:'移',label:{cn:'移',en:'Tracking'}},
    {value:'跟',label:{cn:'跟',en:'Follow'}},
    {value:'升',label:{cn:'升',en:'Crane up'}},
    {value:'降',label:{cn:'降',en:'Crane down'}},
    {value:'环绕',label:{cn:'环绕',en:'Orbit'}},
    {value:'手持',label:{cn:'手持',en:'Handheld'}},
    {value:'肩扛',label:{cn:'肩扛',en:'Shoulder'}},
    {value:'滑轨',label:{cn:'滑轨',en:'Slider'}},
    {value:'斯坦尼康',label:{cn:'斯坦尼康',en:'Steadicam'}}
  ];

  var LONG_PRESS_MS = 1200;  // long-press duration
  var currentLang = localStorage.getItem('v-ing-lang') || 'zh';

  // Multi-project data
  var projects = [];       // array of {id, projectName, shootDate, rows, lastUpdated}
  var currentProjectId = null;  // currently editing project id (null = new)
  var hasUnsavedChanges = false;

  // Long-press guard: prevents DOM rebuild during press
  var sbLongPressActive = false;
  var sbPendingRender = false;
  // Track last touch time to suppress compatibility mouse events
  var sbLastTouchTime = 0;
  // Track currently swiped-open card (for left-swipe delete)
  var sbSwipedCard = null;
  // Expose long-press state to outer scope (for auto-refresh guard)
  try{ Object.defineProperty(window, '__sbLongPressActive', {get: function(){ return sbLongPressActive; }}); }catch(e){ window.__sbLongPressActive = false; }

  // DOM refs
  var projectListView = document.getElementById('sbProjectListView');
  var editorView = document.getElementById('sbEditorView');
  var detailView = document.getElementById('sbDetailView');
  var projectGrid = document.getElementById('sbProjectGrid');
  var projectEmpty = document.getElementById('sbProjectEmpty');

  var tableBody = document.getElementById('sbTaskList');
  var visualList = document.getElementById('sbVisualList');
  var sbEmpty = document.getElementById('sbEmpty');
  var sbTable = document.getElementById('sbTable');
  var sbAddRow = document.getElementById('sbAddRow');
  var sbSave = document.getElementById('sbSave');
  var sbProjectInput = document.getElementById('sbProjectInput');
  var sbDateInput = document.getElementById('sbDateInput');
  var sbProjectName = document.getElementById('sbProjectName');
  var sbStatusInfo = document.getElementById('sbStatusInfo');
  var sbStatusSync = document.getElementById('sbStatusSync');
  var sbTaskCount = document.getElementById('sbTaskCount');

  var sbAddProject = document.getElementById('sbAddProject');
  var sbBackToList = document.getElementById('sbBackToList');
  var sbDetailBack = document.getElementById('sbDetailBack');
  var sbDetailEdit = document.getElementById('sbDetailEdit');
  var sbBatchShots = document.getElementById('sbBatchShots');
  var sbBatchDialog = document.getElementById('sbBatchDialog');
  var sbBatchText = document.getElementById('sbBatchText');
  var sbBatchClose = document.getElementById('sbBatchClose');
  var sbBatchConfirm = document.getElementById('sbBatchConfirm');
  var sbDetailTitle = document.getElementById('sbDetailTitle');
  var sbDetailInfo = document.getElementById('sbDetailInfo');
  var sbDetailTaskList = document.getElementById('sbDetailTaskList');
  var sbDetailVisualList = document.getElementById('sbDetailVisualList');
  var sbVoiceoverInput = document.getElementById('sbVoiceoverInput');
  var sbDetailVoiceover = document.getElementById('sbDetailVoiceover');

  function t(cn,en){
    return currentLang === 'en' ? en : cn;
  }

  function genId(){
    return 'sb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,6);
  }

  function createEmptyRow(){
    return {shotTask:'',visual:'',done:false};
  }

  // Collapsible section headers (toggle .collapsed on parent .sb-section)
  function setupCollapsible(scope){
    if(!scope) scope = document;
    var headers = scope.querySelectorAll('.sb-section-header');
    headers.forEach(function(h){
      if(h._toggled) return;
      h._toggled = true;
      h.classList.add('sb-section-header-toggle');
      if(!h.querySelector('.sb-section-toggle-icon')){
        var ic = document.createElement('span');
        ic.className = 'sb-section-toggle-icon';
        ic.textContent = '▼';
        h.appendChild(ic);
      }
      h.addEventListener('click', function(){
        var s = h.closest('.sb-section');
        if(s) s.classList.toggle('collapsed');
      });
    });
  }

  function getShotSizeLabel(val){
    for(var i=0;i<SHOT_SIZES.length;i++){
      if(SHOT_SIZES[i].value === val) return t(SHOT_SIZES[i].label.cn, SHOT_SIZES[i].label.en);
    }
    return '';
  }

  function getMovementLabel(val){
    for(var i=0;i<MOVEMENTS.length;i++){
      if(MOVEMENTS[i].value === val) return t(MOVEMENTS[i].label.cn, MOVEMENTS[i].label.en);
    }
    return '';
  }

  /* ---------- Project List Rendering ---------- */
  function renderProjectList(){
    if(!projectGrid) return;

    // Defer render if a long-press is in progress to avoid interrupting it
    if(sbLongPressActive){
      sbPendingRender = true;
      return;
    }
    sbPendingRender = false;
    projectGrid.innerHTML = '';

    if(projects.length === 0){
      if(projectEmpty) projectEmpty.style.display = '';
      return;
    }
    if(projectEmpty) projectEmpty.style.display = 'none';

    projects.forEach(function(proj){
      var card = document.createElement('div');
      card.className = 'sb-pcard';
      card.setAttribute('data-pid', proj.id);

      var shotCount = (proj.rows || []).length;
      var updated = proj.lastUpdated ? new Date(proj.lastUpdated).toLocaleString() : '--';

      card.innerHTML =
        '<div class="sb-pcard-action">' +
          '<button class="sb-pcard-del-btn" type="button">' +
            '<div class="sb-pcard-del-fill"></div>' +
            '<div class="sb-pcard-del-icon">' +
              '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path></svg>' +
            '</div>' +
            '<span class="sb-pcard-del-label">' + t('删除','Delete') + '</span>' +
          '</button>' +
        '</div>' +
        '<div class="sb-pcard-content">' +
          '<div class="sb-pcard-progress"></div>' +
          '<div class="sb-pcard-body">' +
            '<div class="sb-pcard-name">' + escapeHtml(proj.projectName || t('未命名项目','Untitled Project')) + '</div>' +
            '<div class="sb-pcard-meta">' +
              '<span class="sb-pcard-shots">' + shotCount + ' ' + t('任务','tasks') + '</span>' +
              (proj.shootDate ? '<span class="sb-pcard-date">' + escapeHtml(proj.shootDate) + '</span>' : '') +
            '</div>' +
            '<div class="sb-pcard-updated">' + t('更新于','Updated') + ' ' + updated + '</div>' +
          '</div>' +
          '<div class="sb-pcard-hint">' + t('左滑露出删除 · 长按删除按钮确认','Swipe left · Long-press delete to confirm') + '</div>' +
        '</div>';

      // Delete button: long-press to delete with progress bar
      var delBtn = card.querySelector('.sb-pcard-del-btn');
      if(delBtn){
        bindDeleteLongPress(delBtn, proj.id, proj.projectName || t('未命名项目','Untitled Project'));
      }

      // Long-press + swipe handler
      bindLongPress(card, proj.id);

      projectGrid.appendChild(card);
    });
  }

  /* ---------- Delete Project ---------- */

  /* Delete via long-press: progress bar fills, release early = cancel */
  var DEL_PRESS_MS = 1200;

  function bindDeleteLongPress(btn, pid, name){
    var delTimer = null;
    var delDone = false;
    var pressing = false;
    var lastTouch = 0;

    function startDelPress(e){
      if(pressing) return;
      // Only start if the card is in swiped-left state
      var card = btn.closest('.sb-pcard');
      if(!card || !card.classList.contains('swiped-left')) return;

      pressing = true;
      delDone = false;
      e.preventDefault();
      e.stopPropagation();

      btn.classList.add('pressing');

      delTimer = setTimeout(function(){
        delDone = true;
        pressing = false;
        btn.classList.remove('pressing');
        btn.classList.add('done');
        // Small delay for the "done" animation
        setTimeout(function(){
          deleteProject(pid);
        }, 200);
      }, DEL_PRESS_MS);
    }

    function endDelPress(e){
      if(!pressing) return;
      pressing = false;

      if(delTimer){ clearTimeout(delTimer); delTimer = null; }
      btn.classList.remove('pressing');

      if(!delDone && e && e.preventDefault){
        e.preventDefault();
        e.stopPropagation();
      }
    }

    // Mouse
    btn.addEventListener('mousedown', function(e){
      if(e.button !== 0) return;
      if(Date.now() - lastTouch < 800) return;
      startDelPress(e);
    });
    btn.addEventListener('mouseup', endDelPress);
    btn.addEventListener('mouseleave', endDelPress);

    // Touch
    btn.addEventListener('touchstart', function(e){
      lastTouch = Date.now();
      startDelPress(e);
    }, {passive:false});
    btn.addEventListener('touchend', function(e){
      lastTouch = Date.now();
      endDelPress(e);
    });
    btn.addEventListener('touchcancel', endDelPress);

    // Prevent click navigation
    btn.addEventListener('click', function(e){
      e.preventDefault();
      e.stopPropagation();
    });
  }

  function deleteProject(pid){
    var idx = projects.findIndex(function(p){ return p.id === pid; });
    if(idx < 0) return;

    var proj = projects[idx];
    var projName = proj.projectName || t('未命名项目','Untitled Project');

    // Remove from projects array
    projects.splice(idx, 1);

    // Update window.__vingData
    if(window.__vingData){
      window.__vingData.storyboardProjects = projects.map(function(p){
        return {
          id: p.id,
          projectName: p.projectName || '',
          shootDate: p.shootDate || '',
          rows: (p.rows || []).map(function(r){
            return {shotTask:r.shotTask||'',visual:r.visual||'',done:r.done||false};
          }),
          lastUpdated: p.lastUpdated || new Date().toISOString()
        };
      });

      // Operation log
      if(window.__vingData.operationLog && Array.isArray(window.__vingData.operationLog)){
        var now = new Date();
        var bjTime = new Date(now.getTime() + 8 * 3600 * 1000);
        window.__vingData.operationLog.push({
          date: bjTime.toISOString().slice(0,10),
          time: bjTime.toISOString().slice(11,16),
          action: t('删除计划项目：','Deleted plan project: ') + projName,
          status: t('完成','Done')
        });
      }

      // Save to cloud
      if(typeof window.__ghSave === 'function'){
        window.__ghSave(window.__vingData);
      }
    }

    renderProjectList();
  }

  function escapeHtml(str){
    var div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  /* ---------- Long Press + Swipe-to-Delete ---------- */
  var SWIPE_THRESHOLD = 10;     // px to start swiping
  var SWIPE_ACTION_W = 80;      // width of delete action
  var SWIPE_OPEN_THRESHOLD = 40; // px to snap open

  function bindLongPress(card, pid){
    var pressTimer = null;
    var triggered = false;
    var startX = 0, startY = 0;
    var isPressing = false;
    var isSwiping = false;
    var swipeDx = 0;
    var contentEl = card.querySelector('.sb-pcard-content');

    function startPress(e){
      if(isPressing) return;
      isPressing = true;
      triggered = false;
      isSwiping = false;
      swipeDx = 0;

      // Close any other swiped-open card
      if(sbSwipedCard && sbSwipedCard !== card){
        sbSwipedCard.classList.remove('swiped-left');
        sbSwipedCard = null;
      }

      sbLongPressActive = true;
      card.classList.add('long-pressing');

      if(e.touches && e.touches[0]){
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
      } else if(e.clientX !== undefined){
        startX = e.clientX;
        startY = e.clientY;
      }

      requestAnimationFrame(function(){
        var bar = card.querySelector('.sb-pcard-progress');
        if(bar){
          bar.classList.add('active');
        }
      });

      pressTimer = setTimeout(function(){
        triggered = true;
        isPressing = false;
        sbLongPressActive = false;
        card.classList.remove('long-pressing');
        var bar2 = card.querySelector('.sb-pcard-progress');
        if(bar2) bar2.classList.remove('active');
        openDetailPage(pid);
      }, LONG_PRESS_MS);
    }

    function cancelPress(keepPressing){
      if(!keepPressing){
        isPressing = false;
        sbLongPressActive = false;
      }
      card.classList.remove('long-pressing');
      var bar = card.querySelector('.sb-pcard-progress');
      if(bar) bar.classList.remove('active');
      if(pressTimer){ clearTimeout(pressTimer); pressTimer = null; }
      if(!keepPressing && sbPendingRender){
        setTimeout(function(){ renderProjectList(); }, 0);
      }
    }

    // Handle touch/mouse move — swipe detection + real-time transform
    function handleMove(e){
      if(!isPressing && !isSwiping) return;

      var cx, cy;
      if(e.touches && e.touches[0]){
        cx = e.touches[0].clientX;
        cy = e.touches[0].clientY;
      } else if(e.clientX !== undefined){
        cx = e.clientX;
        cy = e.clientY;
      } else return;

      var dx = cx - startX;
      var dy = cy - startY;

      if(!isSwiping){
        // Not swiping yet — check threshold
        if(Math.abs(dx) > SWIPE_THRESHOLD || Math.abs(dy) > SWIPE_THRESHOLD){
          // Horizontal movement dominates → start swiping
          if(Math.abs(dx) > Math.abs(dy)){
            isSwiping = true;
            cancelPress(true); // cancel long-press timer but keep isPressing for swipe tracking
          } else {
            // Vertical movement → just cancel long-press
            cancelPress();
            return;
          }
        } else {
          return; // within tolerance, keep long-pressing
        }
      }

      if(isSwiping && contentEl){
        swipeDx = dx;
        var isOpen = card.classList.contains('swiped-left');
        var base = isOpen ? -SWIPE_ACTION_W : 0;
        var offset = Math.max(-SWIPE_ACTION_W, Math.min(0, base + dx));
        contentEl.style.transition = 'none';
        contentEl.style.transform = 'translateX(' + offset + 'px)';
      }
    }

    function endSwipe(){
      if(!isSwiping) return false;
      isSwiping = false;

      if(contentEl){
        contentEl.style.transition = '';
        contentEl.style.transform = '';
      }

      var isOpen = card.classList.contains('swiped-left');
      var base = isOpen ? -SWIPE_ACTION_W : 0;
      var total = base + swipeDx;

      if(total < -SWIPE_OPEN_THRESHOLD){
        card.classList.add('swiped-left');
        sbSwipedCard = card;
      } else {
        card.classList.remove('swiped-left');
        if(sbSwipedCard === card) sbSwipedCard = null;
      }

      isPressing = false;
      sbLongPressActive = false;
      return true;
    }

    // ---- Mouse events ----
    card.addEventListener('mousedown', function(e){
      if(e.target.closest('button')) return;
      if(e.button !== 0) return;
      if(Date.now() - sbLastTouchTime < 800) return;
      startPress(e);
    });
    card.addEventListener('mousemove', function(e){
      if(isPressing && (isSwiping || (e.buttons & 1))){
        handleMove(e);
      }
    });
    card.addEventListener('mouseup', function(e){
      if(triggered){
        e.preventDefault();
        e.stopPropagation();
      }
      if(endSwipe()) return;
      cancelPress();
    });
    card.addEventListener('mouseleave', function(){
      if(isSwiping){ endSwipe(); }
      else { cancelPress(); }
    });

    // ---- Touch events ----
    card.addEventListener('touchstart', function(e){
      if(e.target.closest('button')) return;
      sbLastTouchTime = Date.now();
      startPress(e);
    }, {passive:true});
    card.addEventListener('touchmove', handleMove, {passive:true});
    card.addEventListener('touchend', function(e){
      sbLastTouchTime = Date.now();
      if(triggered){
        e.preventDefault();
        e.stopPropagation();
      }
      if(endSwipe()) return;
      cancelPress();
    });
    card.addEventListener('touchcancel', function(){
      if(isSwiping){ endSwipe(); }
      else { cancelPress(); }
    });

    // ---- Click: close swiped card or prevent long-press navigation ----
    card.addEventListener('click', function(e){
      if(triggered){
        e.preventDefault();
        e.stopPropagation();
        triggered = false;
        return;
      }
      if(card.classList.contains('swiped-left')){
        e.preventDefault();
        e.stopPropagation();
        card.classList.remove('swiped-left');
        sbSwipedCard = null;
      }
    });
  }

  /* ---------- Detail Page (read-only view) ---------- */
  function openDetailPage(pid){
    var proj = projects.find(function(p){ return p.id === pid; });
    if(!proj) return;

    // Collapse: hide project list, show detail
    if(projectListView) projectListView.style.display = 'none';
    if(editorView) editorView.style.display = 'none';
    if(detailView){
      detailView.style.display = '';
      detailView.classList.add('visible');
    }

    // Populate
    if(sbDetailTitle) sbDetailTitle.textContent = proj.projectName || t('未命名项目','Untitled Project');

    if(sbDetailInfo){
      var shotCount = (proj.rows || []).length;
      sbDetailInfo.innerHTML =
        '<span><span class="sb-detail-label">' + t('项目名称','Project') + ':</span> ' + escapeHtml(proj.projectName || '--') + '</span>' +
        '<span><span class="sb-detail-label">' + t('拍摄日期','Shoot Date') + ':</span> ' + escapeHtml(proj.shootDate || '--') + '</span>' +
        '<span><span class="sb-detail-label">' + t('任务数','Tasks') + ':</span> ' + shotCount + '</span>';
    }

    // Render read-only table
    if(sbDetailTaskList){
      sbDetailTaskList.innerHTML = '';
      if(!proj.rows || proj.rows.length === 0){
        sbDetailTaskList.innerHTML = '<div style="text-align:center;padding:30px;color:var(--text-quaternary)">' + t('暂无任务','No tasks') + '</div>';
      } else {
        proj.rows.forEach(function(row, idx){
          var card = document.createElement('div');
          card.className = 'sb-task-card' + (row.done ? ' done' : '');
          card.innerHTML =
            '<div class="sb-task-card-content">' +
              '<span class="sb-task-num">' + (idx + 1) + '</span>' +
              '<span class="sb-task-text">' + escapeHtml(row.shotTask || '') + '</span>' +
            '</div>' +
            (row.done ? '<span class="sb-task-badge">' + t('已完成','Done') + '</span>' : '');
          sbDetailTaskList.appendChild(card);
        });
      }
    }

    if(sbDetailVisualList){
      sbDetailVisualList.innerHTML = '';
      if(!proj.rows || proj.rows.length === 0){
        sbDetailVisualList.innerHTML = '<div style="text-align:center;padding:30px;color:var(--text-quaternary)">' + t('暂无画面内容','No visual content') + '</div>';
      } else {
        proj.rows.forEach(function(row, idx){
          var item = document.createElement('div');
          item.className = 'sb-visual-item';
          item.innerHTML =
            '<div class="sb-visual-num">' + (idx + 1) + '</div>' +
            '<div class="sb-visual-text" style="white-space:pre-wrap;word-break:break-word">' + escapeHtml(row.visual || '') + '</div>';
          sbDetailVisualList.appendChild(item);
        });
      }
    }

    // Render voiceover (per-project)
    if(sbDetailVoiceover){
      if(proj.voiceover && proj.voiceover.trim()){
        sbDetailVoiceover.textContent = proj.voiceover;
        sbDetailVoiceover.style.color = '';
      } else {
        sbDetailVoiceover.textContent = t('暂无口播稿','No voiceover');
        sbDetailVoiceover.style.color = 'var(--text-quaternary)';
      }
    }

    // Store current project id for edit button
    detailView.setAttribute('data-pid', pid);

    // Smooth scroll to top of detail
    if(detailView) detailView.scrollIntoView({behavior:'smooth',block:'start'});
  }

  function backToProjectList(){
    if(detailView){ detailView.style.display = 'none'; detailView.classList.remove('visible'); }
    if(editorView){ editorView.style.display = 'none'; editorView.classList.remove('visible'); }
    if(projectListView) projectListView.style.display = '';
    renderProjectList();
  }

  /* ---------- Editor (add/edit project) ---------- */
  function openEditor(pid){
    // pid = null for new project, or existing project id
    currentProjectId = pid || null;
    hasUnsavedChanges = false;

    if(projectListView) projectListView.style.display = 'none';
    if(detailView) detailView.style.display = 'none';
    if(editorView){
      editorView.style.display = '';
      editorView.classList.add('visible');
    }

    var proj = pid ? projects.find(function(p){ return p.id === pid; }) : null;

    if(sbProjectInput) sbProjectInput.value = proj ? (proj.projectName || '') : '';
    if(sbDateInput) sbDateInput.value = proj ? (proj.shootDate || '') : '';
    if(sbProjectName) sbProjectName.textContent = proj ? (proj.projectName || t('未命名项目','Untitled Project')) : t('新项目','New Project');
    if(sbVoiceoverInput) sbVoiceoverInput.value = (proj && proj.voiceover) ? proj.voiceover : '';

    // Clear and load rows
    if(proj && proj.rows && proj.rows.length > 0){
      renderAllRows(proj.rows);
    } else {
      renderAllRows([createEmptyRow()]);
    }

    if(sbStatusSync){
      sbStatusSync.textContent = '';
      sbStatusSync.className = 'sb-status-sync';
    }

    // Safety: re-resize all textareas after a frame to ensure correct heights
    requestAnimationFrame(function(){
      if(tableBody){
        tableBody.querySelectorAll('textarea.sb-cell').forEach(function(ta){
          autoResizeTextarea(ta);
        });
      }
      if(visualList){
        visualList.querySelectorAll('textarea.sb-cell').forEach(function(ta){
          autoResizeTextarea(ta);
        });
      }
      if(sbVoiceoverInput) autoResizeTextarea(sbVoiceoverInput);
    });

    if(editorView) editorView.scrollIntoView({behavior:'smooth',block:'start'});
  }

  function getCurrentProjectData(){
    var rows = editRows.map(function(r){
      return {
        shotTask: r.shotTask || '',
        visual: r.visual || '',
        done: r.done || false
      };
    });
    return {
      id: currentProjectId || genId(),
      projectName: sbProjectInput ? sbProjectInput.value.trim() : '',
      shootDate: sbDateInput ? sbDateInput.value : '',
      rows: rows,
      voiceover: sbVoiceoverInput ? sbVoiceoverInput.value : '',
      lastUpdated: new Date().toISOString(),
      _local: !currentProjectId,  // true if this is a new unsaved project
      _saved: false
    };
  }

  /* ---------- Auto-resize textarea ---------- */
  function autoResizeTextarea(ta){
    if(!ta) return;
    // Reset height to auto to get true scrollHeight
    ta.style.height = '0px';
    // Force browser layout
    var sh = ta.scrollHeight;
    ta.style.height = Math.max(sh, 28) + 'px';
  }

  /* ---------- Row Rendering: Task Cards + Visual Textareas ---------- */

  // Current editing rows (shared state)
  var editRows = [];

  function renderAllRows(rows){
    editRows = rows || [];
    renderTaskCards();
    renderVisualList();
    updateStatusInfo();
    updateEmptyState();
  }

  function renderTaskCards(){
    if(!tableBody) return;
    tableBody.innerHTML = '';
    editRows.forEach(function(row, idx){
      var card = document.createElement('div');
      card.className = 'sb-task-card' + (row.done ? ' done' : '');
      card.setAttribute('data-idx', idx);
      card.innerHTML =
        '<div class="sb-task-card-content">' +
          '<span class="sb-task-num">' + (idx + 1) + '</span>' +
          '<span class="sb-task-text" ' + (row.done ? '' : 'contenteditable="true"') + ' data-field="shotTask">' + escapeHtml(row.shotTask || '') + '</span>' +
        '</div>' +
        '<div class="sb-task-progress"></div>';
      tableBody.appendChild(card);

      // Long-press: if not done → mark green/done; if done → delete
      bindTaskLongPress(card, idx, !!row.done);

      // Editable text (only when not done)
      var textEl = card.querySelector('[data-field="shotTask"]');
      if(textEl && !row.done){
        textEl.addEventListener('input', function(){
          editRows[idx].shotTask = textEl.textContent;
          markUnsaved();
        });
      }
    });

    // Update count
    if(sbTaskCount) sbTaskCount.textContent = editRows.length;
  }

  function renderVisualList(){
    if(!visualList) return;
    visualList.innerHTML = '';
    editRows.forEach(function(row, idx){
      var item = document.createElement('div');
      item.className = 'sb-visual-item';
      item.innerHTML =
        '<div class="sb-visual-num">' + (idx + 1) + '</div>' +
        '<textarea class="sb-cell sb-cell-desc" data-idx="' + idx + '" data-placeholder="' + t('描述画面...','Describe visual...') + '" rows="2">' + escapeHtml(row.visual || '') + '</textarea>';
      visualList.appendChild(item);

      var ta = item.querySelector('textarea');
      autoResizeTextarea(ta);
      ta.addEventListener('input', function(){
        autoResizeTextarea(ta);
        editRows[idx].visual = ta.value;
        markUnsaved();
      });
    });
  }

  // Long-press: if not done → progress fills → turn green (done)
  //            if already done → progress fills → delete
  function bindTaskLongPress(card, idx, isDone){
    var pressTimer = null;
    var pressing = false;

    function startPress(e){
      if(pressing) return;
      // Don't long-press when editing text
      if(e.target && e.target.closest && e.target.closest('[contenteditable]')) return;
      pressing = true;
      card.classList.add('pressing');
      var bar = card.querySelector('.sb-task-progress');
      if(bar) bar.classList.add('active');

      pressTimer = setTimeout(function(){
        pressing = false;
        card.classList.remove('pressing');
        var bar2 = card.querySelector('.sb-task-progress');
        if(bar2) bar2.classList.remove('active');

        if(isDone){
          // Already green → delete
          editRows.splice(idx, 1);
          renderAllRows(editRows);
        } else {
          // Not done → mark as done (green)
          editRows[idx].done = true;
          renderTaskCards();
        }
        markUnsaved();
      }, 1200);
    }

    function cancelPress(){
      if(pressTimer){ clearTimeout(pressTimer); pressTimer = null; }
      pressing = false;
      card.classList.remove('pressing');
      var bar = card.querySelector('.sb-task-progress');
      if(bar) bar.classList.remove('active');
    }

    card.addEventListener('mousedown', function(e){
      if(e.button !== 0) return;
      startPress(e);
    });
    card.addEventListener('mouseup', cancelPress);
    card.addEventListener('mouseleave', cancelPress);
    card.addEventListener('touchstart', function(e){
      if(e.target && e.target.closest && e.target.closest('[contenteditable]')) return;
      e.preventDefault();
      startPress(e);
    }, {passive:false});
    card.addEventListener('touchend', cancelPress);
    card.addEventListener('touchcancel', cancelPress);
  }

  function renderRows(rows){
    renderAllRows(rows && rows.length ? rows : [createEmptyRow()]);
  }

  function addRow(){
    editRows.push(createEmptyRow());
    renderTaskCards();
    renderVisualList();
    updateStatusInfo();
    updateEmptyState();
    markUnsaved();
    if(tableBody && tableBody.lastElementChild){
      tableBody.lastElementChild.scrollIntoView({behavior:'smooth',block:'center'});
    }
  }

  /* ---------- Status helpers ---------- */
  function updateStatusInfo(){
    var count = editRows.length;
    if(sbStatusInfo) sbStatusInfo.textContent = t('共 ','Total: ') + count + t(' 个任务',' tasks');
  }

  function updateEmptyState(){
    var count = editRows.length;
    if(sbEmpty) sbEmpty.style.display = count === 0 ? '' : 'none';
  }

  function markUnsaved(){
    hasUnsavedChanges = true;
    if(sbStatusSync){
      sbStatusSync.textContent = t('未保存','Unsaved');
      sbStatusSync.className = 'sb-status-sync';
    }
  }

  function markSaving(){
    if(sbStatusSync){
      sbStatusSync.textContent = t('保存中...','Saving...');
      sbStatusSync.className = 'sb-status-sync saving';
    }
  }

  function markSaved(){
    hasUnsavedChanges = false;
    if(sbStatusSync){
      sbStatusSync.textContent = t('已同步','Synced');
      sbStatusSync.className = 'sb-status-sync saved';
    }
  }

  /* ---------- Save ---------- */
  function saveToCloud(){
    var projData = getCurrentProjectData();

    if(projData.rows.length === 0 && !projData.projectName){
      if(sbStatusSync){
        sbStatusSync.textContent = t('无内容可保存','Nothing to save');
        sbStatusSync.className = 'sb-status-sync';
      }
      return;
    }

    markSaving();

    // Update or add to projects array
    var existingIdx = projects.findIndex(function(p){ return p.id === projData.id; });
    if(existingIdx >= 0){
      // Preserve _local/_saved flags from existing project
      projData._local = projects[existingIdx]._local || projData._local;
      projData._saved = projects[existingIdx]._saved || false;
      projects[existingIdx] = projData;
    } else {
      projects.push(projData);
      currentProjectId = projData.id;  // now we're editing an existing project
    }

    // Save to window.__vingData (strip internal flags)
    if(window.__vingData){
      window.__vingData.storyboardProjects = projects.map(function(p){
        return {
          id: p.id,
          projectName: p.projectName || '',
          shootDate: p.shootDate || '',
          rows: (p.rows || []).map(function(r){
            return {
              shotTask: r.shotTask || '',
              visual: r.visual || '',
              done: r.done || false
            };
          }),
          voiceover: p.voiceover || '',
          lastUpdated: p.lastUpdated || new Date().toISOString()
        };
      });

      // Operation log
      if(window.__vingData.operationLog && Array.isArray(window.__vingData.operationLog)){
        var now = new Date();
        var bjTime = new Date(now.getTime() + 8 * 3600 * 1000);
        window.__vingData.operationLog.push({
          date: bjTime.toISOString().slice(0,10),
          time: bjTime.toISOString().slice(11,16),
          action: t('计划更新：','Plan update: ') + (projData.projectName || t('未命名','Untitled')) + '（' + projData.rows.length + t('个任务',' tasks') + '）',
          status: t('完成','Done')
        });
      }

      if(typeof window.__ghSave === 'function'){
        window.__ghSave(window.__vingData);
        var checkInterval = setInterval(function(){
          var st = window.__ghSyncStatus;
          if(st !== undefined){
            if(st === 'saved' || st === 'success'){
              markSaved();
              // Mark project as saved (no longer local-unsaved)
              var savedIdx = projects.findIndex(function(p){ return p.id === projData.id; });
              if(savedIdx >= 0){
                projects[savedIdx]._saved = true;
                projects[savedIdx]._local = false;
              }
              clearInterval(checkInterval);
              // Auto-collapse to project list after save
              setTimeout(function(){
                backToProjectList();
              }, 800);
            } else if(st === 'error'){
              if(sbStatusSync){
                sbStatusSync.textContent = t('保存失败','Save failed');
                sbStatusSync.className = 'sb-status-sync error';
              }
              clearInterval(checkInterval);
            }
          }
        }, 500);
        setTimeout(function(){ clearInterval(checkInterval); }, 15000);
      } else {
        if(sbStatusSync){
          sbStatusSync.textContent = t('保存功能未就绪','Save unavailable');
          sbStatusSync.className = 'sb-status-sync error';
        }
      }
    } else {
      if(sbStatusSync){
        sbStatusSync.textContent = t('数据未加载','Data not loaded');
        sbStatusSync.className = 'sb-status-sync error';
      }
    }
  }

  /* ---------- Data Sync (called from applyRemoteData) ---------- */
  window.__renderStoryboard = function(data){
    if(!data) return;

    var newProjects = [];

    // Handle old single-project format (migration)
    if(data && !Array.isArray(data) && (data.projectName || data.rows)){
      newProjects.push({
        id: data.id || genId(),
        projectName: data.projectName || '',
        shootDate: data.shootDate || '',
        rows: Array.isArray(data.rows) ? data.rows.map(function(r){
          return {shotTask:r.shotTask||'',visual:r.visual||'',done:r.done||false};
        }) : [],
        voiceover: data.voiceover || '',
        lastUpdated: data.lastUpdated || new Date().toISOString()
      });
    }

    // Handle new multi-project format
    if(Array.isArray(data)){
      data.forEach(function(proj){
        newProjects.push({
          id: proj.id || genId(),
          projectName: proj.projectName || '',
          shootDate: proj.shootDate || '',
          rows: Array.isArray(proj.rows) ? proj.rows.map(function(r){
            return {shotTask:r.shotTask||'',visual:r.visual||'',done:r.done||false};
          }) : [],
          voiceover: proj.voiceover || '',
          lastUpdated: proj.lastUpdated || new Date().toISOString()
        });
      });
    }

    if(newProjects.length === 0){
      // Remote has no projects — only keep truly local-unsaved ones
      var localUnsaved = projects.filter(function(p){ return p._local && !p._saved; });
      if(localUnsaved.length > 0 && localUnsaved.length !== projects.length){
        projects = localUnsaved;
        renderProjectList();
      }
      return;
    }

    // Content-based signature for fuzzy matching / dedup
    function sig(p){
      // Include row content for stronger dedup
      var rowSig = (p.rows || []).map(function(r){
        return [r.shotTask||'',r.visual||'',r.done||false].join(',');
      }).join('||');
      return (p.projectName || '') + '|' + (p.shootDate || '') + '|' + (p.rows || []).length + '|' + (p.voiceover || '') + '|' + rowSig;
    }

    // Deduplicate by ID first (keep last occurrence)
    var seenIds = {};
    newProjects = newProjects.filter(function(p){
      if(seenIds[p.id]) return false;
      seenIds[p.id] = true;
      return true;
    });

    // Deduplicate by content signature (keep first occurrence per signature)
    // This removes duplicate projects that have different IDs but identical content
    var seenSigs = {};
    newProjects = newProjects.filter(function(p){
      var s = sig(p);
      if(seenSigs[s]) return false;
      seenSigs[s] = true;
      return true;
    });

    // Build signature map for localOnly matching
    var remoteSigs = {};
    newProjects.forEach(function(p){ remoteSigs[sig(p)] = p.id; });

    // Only preserve truly local-unsaved projects (created locally, never saved to remote)
    // Match by ID first, then by content signature as fallback
    var localOnly = projects.filter(function(lp){
      // Skip if already matched by ID
      if(newProjects.find(function(np){ return np.id === lp.id; })) return false;
      // Skip if matched by content (same project already in remote with different ID)
      var lpSig = sig(lp);
      if(remoteSigs[lpSig]) return false;
      // Only keep if it's a local-unsaved project
      return lp._local && !lp._saved;
    });

    var hadDuplicates = newProjects.length > 0 && window.__vingData
      && Array.isArray(window.__vingData.storyboardProjects)
      && window.__vingData.storyboardProjects.length > (newProjects.length + localOnly.length);

    projects = newProjects.concat(localOnly);

    // Sync cleaned data back to __vingData so future saves write clean data
    if(hadDuplicates && window.__vingData){
      window.__vingData.storyboardProjects = projects.map(function(p){
        return {
          id: p.id,
          projectName: p.projectName || '',
          shootDate: p.shootDate || '',
          rows: (p.rows || []).map(function(r){
            return {shotTask:r.shotTask||'',visual:r.visual||'',done:r.done||false};
          }),
          voiceover: p.voiceover || '',
          lastUpdated: p.lastUpdated || new Date().toISOString()
        };
      });
      // Trigger background save to clean up remote data
      if(typeof window.__ghSave === 'function'){
        console.log('[Storyboard] Auto-cleaning duplicate projects in remote data');
        window.__ghSave(window.__vingData);
      }
    }

    renderProjectList();
  };

  /* ---------- Init ---------- */
  function init(){
    if(!tableBody && !projectGrid) return;

    // Load projects from __vingData
    if(window.__vingData){
      if(window.__vingData.storyboardProjects && Array.isArray(window.__vingData.storyboardProjects)){
        var rawProjects = window.__vingData.storyboardProjects.map(function(p){
          return {
            id: p.id || genId(),
            projectName: p.projectName || '',
            shootDate: p.shootDate || '',
            rows: Array.isArray(p.rows) ? p.rows.map(function(r){
              return {shotTask:r.shotTask||'',visual:r.visual||'',done:r.done||false};
            }) : [],
            voiceover: p.voiceover || '',
            lastUpdated: p.lastUpdated || '',
            _local: false,
            _saved: true
          };
        });
        // Deduplicate by content signature on initial load too
        var initSeenIds = {};
        var initSeenSigs = {};
        projects = rawProjects.filter(function(p){
          if(initSeenIds[p.id]) return false;
          initSeenIds[p.id] = true;
          var rowSig = (p.rows||[]).map(function(r){
            return [r.shotTask||'',r.visual||'',r.done||false].join(',');
          }).join('||');
          var s = (p.projectName||'')+'|'+(p.shootDate||'')+'|'+(p.rows||[]).length+'|'+(p.voiceover||'')+'|'+rowSig;
          if(initSeenSigs[s]) return false;
          initSeenSigs[s] = true;
          return true;
        });
      } else if(window.__vingData.storyboard){
        // Migrate old single-project format
        var sb = window.__vingData.storyboard;
        projects = [{
          id: sb.id || genId(),
          projectName: sb.projectName || '',
          shootDate: sb.shootDate || '',
          rows: Array.isArray(sb.rows) ? sb.rows.map(function(r){
            return {shotTask:r.shotTask||'',visual:r.visual||'',done:r.done||false};
          }) : [],
          voiceover: sb.voiceover || '',
          lastUpdated: sb.lastUpdated || '',
          _local: false,
          _saved: true
        }];
      }
    }

    renderProjectList();
    setupCollapsible();

    // Bind buttons
    if(sbAddProject) sbAddProject.addEventListener('click', function(){ openEditor(null); });
    if(sbAddRow) sbAddRow.addEventListener('click', addRow);
    if(sbSave) sbSave.addEventListener('click', saveToCloud);
    if(sbBackToList) sbBackToList.addEventListener('click', backToProjectList);
    if(sbDetailBack) sbDetailBack.addEventListener('click', backToProjectList);
    if(sbDetailEdit) sbDetailEdit.addEventListener('click', function(){
      var pid = detailView.getAttribute('data-pid');
      if(pid) openEditor(pid);
    });

    // Voiceover input (per-project) — mark unsaved on edit
    if(sbVoiceoverInput && !sbVoiceoverInput._bound){
      sbVoiceoverInput._bound = true;
      sbVoiceoverInput.addEventListener('input', function(){
        autoResizeTextarea(sbVoiceoverInput);
        markUnsaved();
      });
    }

    // Batch input shooting shots
    if(sbBatchShots) sbBatchShots.addEventListener('click', function(){
      if(sbBatchDialog) sbBatchDialog.style.display = '';
      if(sbBatchText){
        sbBatchText.focus();
        autoResizeTextarea(sbBatchText);
      }
    });
    if(sbBatchClose) sbBatchClose.addEventListener('click', function(){
      if(sbBatchDialog) sbBatchDialog.style.display = 'none';
    });
    if(sbBatchText) sbBatchText.addEventListener('input', function(){
      autoResizeTextarea(sbBatchText);
    });
    if(sbBatchConfirm) sbBatchConfirm.addEventListener('click', function(){
      var text = sbBatchText ? sbBatchText.value.trim() : '';
      if(text){
        // Split by Chinese period 。 or English period . followed by space/newline
        var shots = text.split(/[。.．]\s*/).filter(function(s){
          return s.trim().length > 0;
        });
        if(shots.length > 0){
          // Keep rows with content
          var existingRows = editRows.filter(function(r){
            return (r.shotTask && r.shotTask.trim()) || (r.visual && r.visual.trim());
          });
          // Add new rows for each shot
          shots.forEach(function(shotText){
            existingRows.push({
              shotTask: shotText.trim(),
              visual: '',
              done: false
            });
          });
          renderAllRows(existingRows);
          markUnsaved();
          // Scroll to last row
          if(tableBody && tableBody.lastElementChild){
            tableBody.lastElementChild.scrollIntoView({behavior:'smooth',block:'center'});
          }
        }
      }
      if(sbBatchDialog) sbBatchDialog.style.display = 'none';
      if(sbBatchText) sbBatchText.value = '';
    });

    // Bind project name input
    if(sbProjectInput){
      sbProjectInput.addEventListener('input', function(){
        if(sbProjectName) sbProjectName.textContent = sbProjectInput.value || t('未命名项目','Untitled Project');
        markUnsaved();
      });
    }
    if(sbDateInput){
      sbDateInput.addEventListener('change', markUnsaved);
    }

    // Warn before leaving if unsaved
    window.addEventListener('beforeunload', function(e){
      if(hasUnsavedChanges){
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  /* ---------- Stale Service Worker Cleanup ---------- */
  if(navigator.serviceWorker){
    navigator.serviceWorker.getRegistrations().then(function(regs){
      regs.forEach(function(r){ r.unregister(); });
    });
  }
  if(window.caches){
    caches.keys().then(function(keys){
      keys.forEach(function(k){ caches.delete(k); });
    });
  }

  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Re-render on language change
  window.addEventListener('ving-lang-changed', function(){
    currentLang = localStorage.getItem('v-ing-lang') || 'zh';
    renderProjectList();
    if(editorView && editorView.style.display !== 'none'){
      // Re-render editor rows from in-memory state (preserves shotTask/visual/done)
      renderAllRows(editRows);
    }
  });

})();

/* ================================================================
   CG Assets Library — 透明图层素材库
   - 读：GET /api/v-ing-cg（公开，无需密码）
   - 写：PUT / DELETE（需 X-Password，与工作台同一密码）
   - 数据存 D1 的 cg_assets 表，字段含 prompt / style，便于复现
   ================================================================ */
(function(){
  'use strict';

  var CG_API = (function(){
    var host = window.location.hostname;
    if(host === 'v-ing-site.pages.dev' || host === 'localhost' || host === '127.0.0.1') return '';
    return 'https://v-ing-site.pages.dev';
  })();
  var PWD_KEY = 'v_ing_ws_pwd';
  var CATEGORIES = ['标题条', '数据卡', '角标', '指针', '转场', '其他'];
  var assets = [];
  var activeCat = '全部';
  var editingId = null;
  var loaded = false;

  function $(id){ return document.getElementById(id); }
  function esc(v){
    return String(v == null ? '' : v)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }
  function pwd(){ return sessionStorage.getItem(PWD_KEY) || ''; }

  function api(method, opts){
    opts = opts || {};
    var url = CG_API + '/api/v-ing-cg' + (opts.query || '');
    var init = { method: method, headers: {} };
    if(opts.body){
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if(opts.auth) init.headers['X-Password'] = pwd();
    return fetch(url, init).then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(data){
        if(!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  /* ---------------- list rendering ---------------- */
  function loadAssets(force){
    if(loaded && !force) return Promise.resolve(assets);
    return api('GET').then(function(d){
      assets = Array.isArray(d.assets) ? d.assets : [];
      loaded = true;
      renderFilters();
      renderGrid();
      return assets;
    }).catch(function(e){
      loaded = true;
      renderFilters();
      renderGrid();
      console.warn('[CG] load failed:', e.message);
    });
  }

  function renderFilters(){
    var box = $('cgFilters');
    if(!box) return;
    var cats = ['全部'].concat(CATEGORIES);
    box.innerHTML = cats.map(function(c){
      return '<button type="button" class="cg-chip' + (c === activeCat ? ' active' : '') +
        '" data-cg-cat="' + esc(c) + '">' + esc(c) + '</button>';
    }).join('');
  }

  function findAsset(id){
    for(var i = 0; i < assets.length; i++){
      if(assets[i].id === id) return assets[i];
    }
    return null;
  }

  function previewHTML(a){
    if(a.webm){
      return '<video muted loop autoplay playsinline preload="metadata"' +
        (a.poster ? ' poster="' + esc(a.poster) + '"' : '') +
        ' src="' + esc(a.webm) + '"></video>';
    }
    if(a.poster){
      return '<img src="' + esc(a.poster) + '" alt="' + esc(a.title) + '" loading="lazy" decoding="async">';
    }
    return '<div class="cg-preview-empty">NO PREVIEW</div>';
  }

  function cardHTML(a){
    var meta = [];
    if(a.size) meta.push(esc(a.size));
    if(a.duration) meta.push(a.duration + 's');
    meta.push('Alpha');
    var downloads = [];
    if(a.webm) downloads.push('<a class="cg-btn cg-btn-primary" href="' + esc(a.webm) + '" download>下载 WebM</a>');
    if(a.frames) downloads.push('<a class="cg-btn" href="' + esc(a.frames) + '" download>PNG 序列</a>');
    if(a.mov) downloads.push('<a class="cg-btn" href="' + esc(a.mov) + '" download>ProRes 4444</a>');
    if(!downloads.length) downloads.push('<span class="cg-meta">文件待上传</span>');

    var promptBlock = '';
    if(a.prompt || a.prompt_ios || a.style){
      // 双提示词时渲染 Win / iOS 切换选项卡，默认显示 Windows
      var dual = !!(a.prompt && a.prompt_ios);
      promptBlock =
        '<div class="cg-prompt" hidden>' +
          (dual ?
            '<div class="cg-tabs">' +
              '<button type="button" class="cg-btn cg-btn-primary" data-cg-tab="win">Windows</button> ' +
              '<button type="button" class="cg-btn cg-btn-ghost" data-cg-tab="ios">iOS</button>' +
            '</div>' : '') +
          (a.prompt ? '<div data-cg-pane="win"><h4>Windows · 提示词</h4><pre>' + esc(a.prompt) + '</pre></div>' : '') +
          (a.prompt_ios ? '<div data-cg-pane="ios"' + (dual ? ' hidden' : '') + '><h4>iOS · 提示词</h4><pre>' + esc(a.prompt_ios) + '</pre></div>' : '') +
          (a.style ? '<h4>Style · 样式参数</h4><pre>' + esc(a.style) + '</pre>' : '') +
          '<button type="button" class="cg-copy" data-cg-copy="' + esc(a.id) + '">复制全部</button>' +
        '</div>';
    }

    return '<article class="cg-card" data-cg-id="' + esc(a.id) + '">' +
      '<div class="cg-preview">' + previewHTML(a) +
        '<span class="cg-badge">ALPHA</span>' +
      '</div>' +
      '<div class="cg-card-body">' +
        '<div class="cg-title-row">' +
          '<h3 class="cg-card-title">' + esc(a.title) + '</h3>' +
          '<span class="cg-cat">' + esc(a.category) + '</span>' +
        '</div>' +
        '<div class="cg-meta">' + meta.join(' · ') + '</div>' +
        '<div class="cg-actions">' + downloads.join('') +
          (promptBlock ? '<button type="button" class="cg-btn cg-btn-ghost" data-cg-toggle="' + esc(a.id) + '">提示词</button>' : '') +
        '</div>' +
        promptBlock +
      '</div>' +
    '</article>';
  }

  function renderGrid(){
    var grid = $('cgGrid');
    var empty = $('cgEmpty');
    if(!grid) return;
    var list = activeCat === '全部' ? assets : assets.filter(function(a){ return a.category === activeCat; });
    grid.innerHTML = list.map(cardHTML).join('');
    if(empty) empty.style.display = list.length ? 'none' : 'block';
  }

  /* ---------------- manage modal ---------------- */
  var BTN_X = '<button type="button" class="cg-modal-x" data-cg-close aria-label="关闭">×</button>';

  function modalShell(bodyHTML){
    return '<div class="cg-modal-backdrop" data-cg-close></div>' +
      '<div class="cg-modal-card" role="dialog" aria-modal="true" aria-labelledby="cgModalTitle">' +
        '<div class="cg-modal-head">' +
          '<h3 id="cgModalTitle">素材管理</h3>' + BTN_X +
        '</div>' +
        '<div class="cg-modal-body">' + bodyHTML + '</div>' +
      '</div>';
  }

  function gateHTML(){
    return modalShell(
      '<div class="cg-gate">' +
        '<p>输入工作台密码后可新增、修改或删除素材。</p>' +
        '<input type="password" id="cgGateInput" autocomplete="current-password" placeholder="密码">' +
        '<button type="button" class="cg-btn cg-btn-primary" id="cgGateBtn">解锁</button>' +
        '<p class="cg-gate-error" id="cgGateError"></p>' +
      '</div>'
    );
  }

  function editorHTML(){
    return modalShell(
      '<div class="cg-manage-list" id="cgManageList"></div>' +
      '<form class="cg-form" id="cgForm" autocomplete="off">' +
        '<label>ID（英文/数字/短横线，留空自动生成）<input name="id" maxlength="64" placeholder="titlebar-glass"></label>' +
        '<label>名称<input name="title" maxlength="120" required placeholder="液态玻璃标题条"></label>' +
        '<label>分类<select name="category">' +
          CATEGORIES.map(function(c){ return '<option value="' + c + '">' + c + '</option>'; }).join('') +
        '</select></label>' +
        '<label>尺寸<input name="size" maxlength="40" placeholder="1920×1080"></label>' +
        '<label>时长（秒）<input name="duration" type="number" step="0.1" min="0" placeholder="4"></label>' +
        '<label>排序（小的靠前）<input name="sort" type="number" step="1" placeholder="0"></label>' +
        '<label class="full">WebM（透明预览/下载）<input name="webm" maxlength="300" placeholder="assets/cg/xxx.webm"></label>' +
        '<label class="full">PNG 序列 zip（AE/PR 用）<input name="frames" maxlength="300" placeholder="assets/cg/xxx-frames.zip"></label>' +
        '<label class="full">ProRes 4444 MOV（可选，文件较大）<input name="mov" maxlength="300" placeholder="assets/cg/xxx.mov"></label>' +
        '<label class="full">封面图（可选）<input name="poster" maxlength="300" placeholder="assets/cg/xxx.png"></label>' +
        '<label class="full">标签（逗号分隔）<input name="tags" maxlength="200" placeholder="液态玻璃,标题,片头"></label>' +
        '<label class="full">提示词 Prompt<textarea name="prompt" rows="5" placeholder="生成提示词（统一交付：ProRes 4444 达芬奇母版；WebM 仅网页预览）..."></textarea></label>' +
        '<label class="full">样式参数 Style（JSON）<textarea name="style" rows="5" class="mono" placeholder="{\"radius\":44,\"duration\":4}"></textarea></label>' +
        '<p class="cg-form-msg" id="cgFormMsg"></p>' +
        '<div class="cg-form-foot">' +
          '<button type="button" class="cg-btn cg-btn-ghost" id="cgFormNew">清空 / 新增</button>' +
          '<button type="button" class="cg-btn cg-btn-danger" id="cgFormDelete" style="display:none;">删除</button>' +
          '<button type="submit" class="cg-btn cg-btn-primary" id="cgFormSave">保存</button>' +
        '</div>' +
      '</form>'
    );
  }

  function openModal(){
    var m = $('cgModal');
    if(!m) return;
    m.classList.add('open');
    m.setAttribute('aria-hidden','false');
    buildModal();
  }

  function closeModal(){
    var m = $('cgModal');
    if(!m) return;
    m.classList.remove('open');
    m.setAttribute('aria-hidden','true');
    m.innerHTML = '';
    editingId = null;
  }

  function buildModal(){
    var m = $('cgModal');
    if(!m) return;
    if(!pwd()){
      m.innerHTML = gateHTML();
      var btn = $('cgGateBtn'), inp = $('cgGateInput');
      function submitGate(){
        var v = (inp.value || '').trim();
        if(!v){ $('cgGateError').textContent = '请输入密码'; return; }
        btn.disabled = true;
        btn.textContent = '验证中...';
        fetch(CG_API + '/api/v-ing-verify', { method:'POST', headers:{'X-Password':v} })
          .then(function(r){ return r.json().catch(function(){ return {}; }); })
          .then(function(d){
            if(d && d.ok){
              sessionStorage.setItem(PWD_KEY, v);
              buildModal();
            }else{
              $('cgGateError').textContent = '密码不对，再试一次';
              btn.disabled = false; btn.textContent = '解锁';
            }
          })
          .catch(function(){
            $('cgGateError').textContent = '网络异常，稍后重试';
            btn.disabled = false; btn.textContent = '解锁';
          });
      }
      btn.addEventListener('click', submitGate);
      inp.addEventListener('keydown', function(e){ if(e.key === 'Enter') submitGate(); });
      setTimeout(function(){ inp.focus(); }, 80);
      return;
    }

    m.innerHTML = editorHTML();
    renderManageList();
    bindEditor();
    fillForm(editingId ? findAsset(editingId) : null);
  }

  function renderManageList(){
    var box = $('cgManageList');
    if(!box) return;
    if(!assets.length){
      box.innerHTML = '<div class="cg-meta">还没有素材，下面填表保存即为新增。</div>';
      return;
    }
    box.innerHTML = assets.map(function(a){
      return '<div class="cg-manage-row' + (a.id === editingId ? ' active' : '') + '">' +
        '<span class="cg-mr-name">' + esc(a.title) + '</span>' +
        '<span class="cg-mr-cat">' + esc(a.category) + '</span>' +
        '<button type="button" data-cg-edit="' + esc(a.id) + '">编辑</button>' +
      '</div>';
    }).join('');
  }

  function fillForm(a){
    var f = $('cgForm');
    if(!f) return;
    var el = f.elements;
    var vals = a || {};
    el.id.value = vals.id || '';
    el.title.value = vals.title || '';
    el.category.value = vals.category || CATEGORIES[0];
    el.size.value = vals.size || '';
    el.duration.value = vals.duration == null ? '' : vals.duration;
    el.sort.value = vals.sort == null ? '' : vals.sort;
    el.webm.value = vals.webm || '';
    el.frames.value = vals.frames || '';
    el.mov.value = vals.mov || '';
    el.poster.value = vals.poster || '';
    el.tags.value = vals.tags || '';
    el.prompt.value = vals.prompt || '';
    el.style.value = vals.style || '';
    var del = $('cgFormDelete');
    if(del) del.style.display = a ? '' : 'none';
    var msg = $('cgFormMsg');
    if(msg){ msg.textContent = ''; msg.className = 'cg-form-msg'; }
  }

  function bindEditor(){
    var form = $('cgForm');
    if(!form) return;

    $('cgFormNew').addEventListener('click', function(){
      editingId = null;
      renderManageList();
      fillForm(null);
    });

    $('cgFormDelete').addEventListener('click', function(){
      if(!editingId) return;
      if(!window.confirm('确定删除这条素材？')) return;
      api('DELETE', { auth:true, query:'?id=' + encodeURIComponent(editingId) })
        .then(function(){
          assets = assets.filter(function(a){ return a.id !== editingId; });
          editingId = null;
          renderManageList(); fillForm(null); renderFilters(); renderGrid();
          notify('已删除', 'ok');
        })
        .catch(function(e){ notify('删除失败：' + e.message, 'err'); });
    });

    $('cgManageList').addEventListener('click', function(e){
      var b = e.target.closest('[data-cg-edit]');
      if(!b) return;
      editingId = b.getAttribute('data-cg-edit');
      renderManageList();
      fillForm(findAsset(editingId));
    });

    form.addEventListener('submit', function(e){
      e.preventDefault();
      var el = form.elements;
      var title = el.title.value.trim();
      if(!title){ notify('名称不能为空', 'err'); return; }
      var styleRaw = el.style.value.trim();
      if(styleRaw){
        try{ JSON.parse(styleRaw); }
        catch(err){ notify('样式参数不是合法 JSON', 'err'); return; }
      }
      var id = el.id.value.trim() || ('cg-' + Date.now().toString(36));
      var payload = {
        id: id,
        title: title,
        category: el.category.value,
        size: el.size.value.trim(),
        duration: el.duration.value === '' ? null : parseFloat(el.duration.value),
        sort: el.sort.value === '' ? 0 : parseInt(el.sort.value, 10),
        webm: el.webm.value.trim(),
        frames: el.frames.value.trim(),
        mov: el.mov.value.trim(),
        poster: el.poster.value.trim(),
        tags: el.tags.value.trim(),
        prompt: el.prompt.value.trim(),
        style: styleRaw
      };
      var saveBtn = $('cgFormSave');
      saveBtn.disabled = true;
      api('PUT', { auth:true, body:{ asset: payload } })
        .then(function(d){
          var saved = d.asset || payload;
          var idx = -1;
          for(var i = 0; i < assets.length; i++){ if(assets[i].id === saved.id){ idx = i; break; } }
          if(idx >= 0) assets[idx] = saved; else assets.push(saved);
          editingId = saved.id;
          el.id.value = saved.id;
          renderManageList();
          renderFilters();
          renderGrid();
          notify('已保存', 'ok');
        })
        .catch(function(err){ notify('保存失败：' + err.message, 'err'); })
        .then(function(){ saveBtn.disabled = false; });
    });
  }

  function notify(text, kind){
    var msg = $('cgFormMsg');
    if(!msg) return;
    msg.textContent = text;
    msg.className = 'cg-form-msg ' + (kind || '');
  }

  /* ---------------- events ---------------- */
  function bindGlobal(){
    var grid = $('cgGrid');
    if(grid){
      grid.addEventListener('click', function(e){
        var tabBtn = e.target.closest('[data-cg-tab]');
        if(tabBtn){
          var pw = tabBtn.closest('.cg-prompt');
          if(pw){
            var tabKey = tabBtn.getAttribute('data-cg-tab');
            var tabBtns = pw.querySelectorAll('[data-cg-tab]');
            for(var ti = 0; ti < tabBtns.length; ti++){
              var on = tabBtns[ti] === tabBtn;
              tabBtns[ti].classList.toggle('cg-btn-primary', on);
              tabBtns[ti].classList.toggle('cg-btn-ghost', !on);
            }
            var panes = pw.querySelectorAll('[data-cg-pane]');
            for(var pi = 0; pi < panes.length; pi++){
              if(panes[pi].getAttribute('data-cg-pane') === tabKey) panes[pi].removeAttribute('hidden');
              else panes[pi].setAttribute('hidden','');
            }
          }
          return;
        }
        var t = e.target.closest('[data-cg-toggle]');
        if(t){
          var card = t.closest('.cg-card');
          var block = card && card.querySelector('.cg-prompt');
          if(block){
            var show = block.hasAttribute('hidden');
            if(show) block.removeAttribute('hidden'); else block.setAttribute('hidden','');
            t.textContent = show ? '收起' : '提示词';
          }
          return;
        }
        var c = e.target.closest('[data-cg-copy]');
        if(c){
          var a = findAsset(c.getAttribute('data-cg-copy'));
          if(!a) return;
          var text = (a.prompt ? 'Windows Prompt:\n' + a.prompt + '\n\n' : '') +
                     (a.prompt_ios ? 'iOS Prompt:\n' + a.prompt_ios + '\n\n' : '') +
                     (a.style ? 'Style:\n' + a.style : '');
          if(navigator.clipboard && navigator.clipboard.writeText){
            navigator.clipboard.writeText(text).then(function(){
              c.textContent = '已复制';
              setTimeout(function(){ c.textContent = '复制全部'; }, 1600);
            });
          }
        }
      });
    }

    var filters = $('cgFilters');
    if(filters){
      filters.addEventListener('click', function(e){
        var b = e.target.closest('[data-cg-cat]');
        if(!b) return;
        activeCat = b.getAttribute('data-cg-cat');
        renderFilters();
        renderGrid();
      });
    }

    var manage = $('cgManageBtn');
    if(manage) manage.addEventListener('click', openModal);

    var modal = $('cgModal');
    if(modal){
      modal.addEventListener('click', function(e){
        if(e.target.closest('[data-cg-close]')) closeModal();
      });
      document.addEventListener('keydown', function(e){
        if(e.key === 'Escape' && modal.classList.contains('open')) closeModal();
      });
    }
  }

  function init(){
    if(!$('view-cg')) return;
    bindGlobal();
    loadAssets();
  }

  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', init);
  }else{
    init();
  }

  // Reload when the view is opened, so an edit made elsewhere shows up
  // without a full refresh. switchView uses history.replaceState (no
  // hashchange event), so listen to the nav clicks and the hash itself.
  function reloadIfCg(){
    if(window.location.hash === '#cg' || document.getElementById('view-cg')?.classList.contains('view-active')){
      loadAssets(true);
    }
  }
  document.addEventListener('click', function(e){
    var nav = e.target.closest('[data-nav="cg"]');
    if(nav) setTimeout(reloadIfCg, 500);
  });
  window.addEventListener('hashchange', reloadIfCg);
})();
