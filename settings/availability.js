/* global t, openModal, closeModal, escapeHtml, entityRow, actionLink, trackSwitch, entityActions, renderEmptyList, formatLastSeen, silenceLabel, byName */

// The Availability tab: the scan, the tiles, watchdog defaults and the devices, one row per physical device and folded by app.
function setupAvailability(page) {
  var api = page.api, showError = page.showError, confirmAction = page.confirmAction;

  var availabilityWatchdogFormWrapper = document.getElementById('availability-watchdog-form-wrapper');
  var availabilityWatchdogForm = document.getElementById('availability-watchdog-form');
  var availabilityWatchdogThresholdInput = document.getElementById('availability-watchdog-thresholdHours');
  var editingWatchdogDeviceId = null;
  var availabilityDefaults = { defaultThresholdHours: 12 };
  // What the all-devices scan found (see the Availability tab): null until Settings has asked, then the
  // API's summary. `scanFilter` is the tile the user tapped to narrow the list.
  var lastScan = null;
  var scanFilter = null;
  function byAppLabel(a, b) { return appLabel(a).localeCompare(appLabel(b)); }
  // The sections and apps the person opened, kept across the redraws of the page.
  var openSections = {};
  var excludedIds = {};
  var excludedAppIds = {};
  // An app by its name; by its id too when two apps have the same name, by the id alone when the name is not known.
  var appNames = {};
  function readAppNames(devices) {
    appNames = {};
    devices.forEach(function (d) { if (d.ownerUri && d.appName) appNames[d.ownerUri] = d.appName; });
  }
  function appLabel(uri) {
    var id = String(uri || '').replace(/^homey:(app|manager):/, '');
    var name = appNames[uri];
    if (!name) return id;
    return Object.keys(appNames).some(function (other) { return other !== uri && appNames[other] === name; }) ? name + ' (' + id + ')' : name;
  }
  // The channels of one physical device (a power strip, a wall switch with several gangs) are one unit, `unitId` being the
  // id of its main channel: they are reachable or lost together. Same rule as the scan (lib/device-units.js).
  function toUnits(devices) {
    var byId = {};
    var units = [];
    devices.forEach(function (d) {
      var id = d.unitId || d.id;
      if (!byId[id]) { byId[id] = { id: id, channels: [] }; units.push(byId[id]); }
      byId[id].channels.push(d);
    });
    units.forEach(function (unit) {
      var main = unit.channels.filter(function (d) { return d.id === unit.id; })[0] || unit.channels[0];
      var down = unit.channels.filter(function (d) { return !d.available; })[0];
      unit.main = main;
      unit.name = main.name;
      unit.zoneName = main.zoneName;
      unit.ownerUri = main.ownerUri || '';
      unit.others = unit.channels.filter(function (d) { return d !== main; });
      unit.available = !down;
      unit.unavailableMessage = down ? down.unavailableMessage : null;
      unit.lastSeenAt = unit.channels.reduce(function (latest, d) { return d.lastSeenAt && (!latest || Date.parse(d.lastSeenAt) > Date.parse(latest)) ? d.lastSeenAt : latest; }, null);
      unit.battery = unit.channels.reduce(function (found, d) {
        var capability = d.capabilitiesObj && d.capabilitiesObj.measure_battery;
        return found === null && capability && typeof capability.value === 'number' ? capability.value : found;
      }, null);
      unit.ignored = Boolean(excludedAppIds[unit.ownerUri] || unit.channels.some(function (d) { return excludedIds[d.id]; }));
    });
    return units;
  }

  // What is wrong with a unit, by the rules of the watchdogs: the app's own silence limit or the default for a unit
  // without one. Worked out from the list on the page, so it is there with the all-devices scan off too.
  function judge(unit, watchdog) {
    var lastSeenMs = unit.lastSeenAt ? Date.parse(unit.lastSeenAt) : NaN;
    var appLimit = (lastScan && lastScan.appHours && lastScan.appHours[unit.ownerUri]) || 0;
    var limitHours = watchdog ? watchdog.thresholdHours : (appLimit || availabilityDefaults.defaultThresholdHours);
    unit.silentMs = isNaN(lastSeenMs) ? 0 : Math.max(0, Date.now() - lastSeenMs);
    var battery = watchdog && Number.isFinite(watchdog.battery) ? watchdog.battery : unit.battery;
    unit.lowBattery = watchdog ? Boolean(watchdog.lowBattery) : battery !== null && availabilityDefaults.batteryWarnPercent > 0 && battery <= availabilityDefaults.batteryWarnPercent;
    unit.level = battery;
    unit.status = !unit.available ? 'unavailable' : (unit.silentMs > limitHours * 3600000 ? 'stale' : (unit.lastSeenAt ? 'ok' : 'never'));
    unit.problem = unit.status === 'unavailable' || unit.status === 'stale' || unit.lowBattery;
    return unit;
  }

  // The kind of a device for the type filter. The class alone is not enough: many apps leave it on "other".
  var KIND_BY_CLASS = {
    sensor: 'sensor', homealarm: 'sensor', smokealarm: 'sensor', light: 'light', socket: 'switch', button: 'switch', remote: 'switch', relay: 'switch',
    airconditioning: 'climate', thermostat: 'climate', heatpump: 'climate', heater: 'climate', fan: 'climate', boiler: 'climate', radiator: 'climate', airpurifier: 'climate', humidifier: 'climate', dehumidifier: 'climate'
  };
  function kindOf(device) {
    var capabilities = device.capabilities || [];
    var known = KIND_BY_CLASS[device.class];
    if (known) return known;
    if (capabilities.indexOf('onoff') !== -1 && (!device.class || device.class === 'other')) return 'switch';
    return (!device.class || device.class === 'other') && capabilities.some(function (id) { return /^alarm_(contact|motion|occupancy|presence|water|smoke)/.test(id); }) ? 'sensor' : 'other';
  }

  // The scan's switch, its button and the line under the tiles.
  function renderScanStatus() {
    var enabled = Boolean(lastScan && lastScan.enabled);
    document.getElementById('availability-scan-switch').checked = enabled;
    document.getElementById('availability-scan-btn').classList.toggle('hidden', !enabled);
    excludedIds = {};
    excludedAppIds = {};
    if (lastScan) {
      lastScan.excludedDevices.forEach(function (d) { excludedIds[d.id] = true; });
      lastScan.excludedApps.forEach(function (uri) { excludedAppIds[uri] = true; });
    }
    var scan = enabled ? lastScan.scan : null;
    var checked = !enabled ? '' : (!scan ? t('The first scan runs a couple of minutes after the app starts. Press Scan now to run it.')
      : t(scan.problems.length ? '{n} devices without a watchdog checked, last scan {at}.' : '{n} devices without a watchdog checked, last scan {at}, no problems found.', { n: scan.monitored, at: new Date(scan.at).toLocaleString() }));
    document.getElementById('availability-scan-stamp').textContent = (checked ? checked + ' ' : '')
      + t('Silent for more than {hours} h counts as not reporting.', { hours: availabilityDefaults.defaultThresholdHours });
  }
  function renderTiles(units) {
    var count = function (test) { return units.filter(test).length; };
    var tiles = [
      ['stale', count(function (u) { return u.status === 'stale'; }), t('Not reporting'), 'is-bad'],
      ['unavailable', count(function (u) { return u.status === 'unavailable'; }), t('Unavailable'), 'is-bad'],
      ['battery', count(function (u) { return u.lowBattery; }), t('Low battery'), 'is-warn'],
      ['ok', count(function (u) { return u.status === 'ok' && !u.lowBattery; }), t('OK'), '']
    ];
    var box = document.getElementById('availability-scan-tiles');
    box.innerHTML = '';
    tiles.forEach(function (tile) {
      var el = document.createElement('button');
      el.type = 'button';
      el.className = 'tile' + (tile[1] && tile[3] ? ' ' + tile[3] : '') + (scanFilter === tile[0] ? ' active' : '');
      el.innerHTML = '<span class="tile-count"></span><span class="tile-label"></span>';
      el.querySelector('.tile-count').textContent = tile[1];
      el.querySelector('.tile-label').textContent = tile[2];
      el.addEventListener('click', function () { scanFilter = scanFilter === tile[0] ? null : tile[0]; redraw(); });
      box.appendChild(el);
    });
    document.getElementById('availability-scan').classList.remove('hidden');
  }
  function redraw() {
    renderScanStatus();
    renderAvailability(lastAvailabilityDevices, lastAvailabilityWatchdogs);
  }
  document.getElementById('availability-scan-btn').addEventListener('click', function () {
    var button = document.getElementById('availability-scan-btn');
    button.disabled = true;
    api('POST', '/availability-scan').then(function (summary) {
      lastScan = summary;
      redraw();
    }).catch(showError).then(function () { button.disabled = false; });
  });
  function setAppHours(uri, value) {
    var hours = Math.round(Number(value));
    api('POST', '/availability-exclusions', { app: uri, hours: Number.isFinite(hours) && hours > 0 ? hours : 0 }).then(function (summary) {
      lastScan = summary;
      redraw();
      // The scan runs again a moment after the change; fetch its result then.
      setTimeout(function () {
        api('GET', '/availability-scan').then(function (fresh) { lastScan = fresh; redraw(); }).catch(function () {});
      }, 4000);
    }).catch(showError);
  }
  function setAppExclusion(uri, excluded) {
    api('POST', '/availability-exclusions', { app: uri, excluded: excluded }).then(function (summary) {
      lastScan = summary;
      redraw();
    }).catch(showError);
  }
  function setExclusion(unit, excluded) {
    var body = { deviceId: unit.id, name: unit.name, excluded: excluded };
    if (!excluded) body.deviceIds = unit.channels.map(function (d) { return d.id; });
    api('POST', '/availability-exclusions', body).then(function (summary) {
      lastScan = summary;
      redraw();
    }).catch(function (error) {
      renderAvailability(lastAvailabilityDevices, lastAvailabilityWatchdogs); // puts the switch back where it really is
      showError(error);
    });
  }
  // The master switch: scan every device without a watchdog, or only watch the ones that have one. Turning it on
  // runs a scan at once so the tiles are not empty until the next interval.
  var scanSwitch = document.getElementById('availability-scan-switch');
  scanSwitch.addEventListener('change', function () {
    var on = scanSwitch.checked;
    scanSwitch.disabled = true;
    api('POST', '/availability-settings', { scanAll: on })
      .then(function (saved) {
        availabilityDefaults = saved;
        return on ? api('POST', '/availability-scan').catch(function () { return null; }) : null;
      })
      .then(function () { scanSwitch.disabled = false; return page.loadAll(); })
      .catch(function (error) { scanSwitch.disabled = false; scanSwitch.checked = !on; showError(error); });
  });
  var DEFAULT_FIELDS = ['defaultThresholdHours', 'startupGraceMinutes', 'unavailableDelaySeconds', 'batteryWarnPercent', 'batteryDelaySeconds', 'scanIntervalMinutes'];
  var defaultsFormWrapper = document.getElementById('availability-defaults-form-wrapper');
  function defaultsField(name) { return document.getElementById('availability-defaults-' + name); }
  function fillDefaultsForm(settings) {
    DEFAULT_FIELDS.forEach(function (name) { defaultsField(name).value = settings[name]; });
    defaultsField('timelineNotifications').checked = settings.timelineNotifications !== false;
    defaultsField('scanAnnounceSilent').checked = settings.scanAnnounceSilent === true;
  }
  document.getElementById('availability-defaults-btn').addEventListener('click', function () {
    api('GET', '/availability-settings').then(function (settings) {
      availabilityDefaults = settings;
      fillDefaultsForm(settings);
      openModal(defaultsFormWrapper);
    }).catch(showError);
  });
  document.getElementById('availability-defaults-cancel-btn').addEventListener('click', function () { closeModal(defaultsFormWrapper); });
  document.getElementById('availability-defaults-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var body = { timelineNotifications: defaultsField('timelineNotifications').checked, scanAnnounceSilent: defaultsField('scanAnnounceSilent').checked };
    DEFAULT_FIELDS.forEach(function (name) { body[name] = Number(defaultsField(name).value); });
    api('POST', '/availability-settings', body).then(function (saved) {
      availabilityDefaults = saved;
      closeModal(defaultsFormWrapper);
      page.loadAll();
    }).catch(showError);
  });
  document.getElementById('availability-cleanup-btn').addEventListener('click', function () {
    confirmAction(t('Remove every watchdog whose device is no longer in Homey?'), function () {
      api('POST', '/availability-watchdogs-cleanup').then(page.loadAll).catch(showError);
    });
  });
  function openAvailabilityWatchdogForm(device, watchdog) {
    editingWatchdogDeviceId = device.id;
    document.getElementById('availability-watchdog-form-name').textContent = device.name;
    availabilityWatchdogThresholdInput.value = watchdog ? watchdog.thresholdHours : availabilityDefaults.defaultThresholdHours;
    document.getElementById('availability-watchdog-ignoreUnavailable').checked = !!(watchdog && watchdog.ignoreUnavailable);
    openModal(availabilityWatchdogFormWrapper);
  }
  document.getElementById('availability-watchdog-cancel-btn').addEventListener('click', function () {
    editingWatchdogDeviceId = null;
    closeModal(availabilityWatchdogFormWrapper);
  });
  availabilityWatchdogForm.addEventListener('submit', function (event) {
    event.preventDefault();
    if (!editingWatchdogDeviceId) return;
    api('POST', '/availability-watchdogs', { deviceId: editingWatchdogDeviceId, thresholdHours: Number(availabilityWatchdogThresholdInput.value), ignoreUnavailable: document.getElementById('availability-watchdog-ignoreUnavailable').checked }).then(function () {
      closeModal(availabilityWatchdogFormWrapper);
      editingWatchdogDeviceId = null;
      return page.loadAll();
    }).catch(showError);
  });

  // Redrawn from the last data received rather than hiding or showing rows.
  var availabilityFilterEl = document.getElementById('availability-filter');
  var availabilityKindEl = document.getElementById('availability-kind');
  var lastAvailabilityDevices = [];
  var lastAvailabilityWatchdogs = [];
  availabilityFilterEl.addEventListener('input', redraw);
  availabilityKindEl.addEventListener('change', redraw);

  // Unavailable first, then the longest-unseen.
  function byAvailabilityRisk(a, b) {
    if (a.available !== b.available) return a.available ? 1 : -1;
    return (a.lastSeenAt || '').localeCompare(b.lastSeenAt || '');
  }

  // One unit in the list: its name with status badges, the meta line and the actions that fit its state.
  // `nameCount` is how many units carry each name: two with the same name (a washer and its second plug, a
  // re-paired device) get a short id so one can be told apart from the other. `showApp` is off inside an app's own group.
  function availabilityRow(unit, watchdog, nameCount, showApp) {
    var badges = [];
    if (unit.status === 'unavailable') badges.push('<span class="badge badge-danger">' + t('Unavailable') + '</span>');
    else if (unit.status === 'stale') badges.push('<span class="badge ' + (watchdog && watchdog.wentUnavailableAt ? 'badge-danger' : 'badge-warn') + '">' + t('Silent {time}', { time: silenceLabel(unit.silentMs) }) + '</span>');
    else if (unit.status === 'never') badges.push('<span class="badge">' + t('No report yet') + '</span>');
    else badges.push('<span class="badge badge-active">' + t('Available') + '</span>');
    if (watchdog) badges.push('<span class="badge">' + t(watchdog.ignoreUnavailable ? 'Watchdog {hours}h, silence only' : 'Watchdog {hours}h', { hours: watchdog.thresholdHours }) + '</span>');
    if (unit.lowBattery) badges.push('<span class="badge badge-danger">' + t('Low battery {percent}%', { percent: Math.round(unit.level) }) + '</span>');
    else if (watchdog && Number.isFinite(watchdog.battery)) badges.push('<span class="badge">' + t('Battery {percent}%', { percent: Math.round(watchdog.battery) }) + '</span>');
    var row = entityRow(escapeHtml(unit.name) + ' ' + badges.join(' '), [
      escapeHtml(unit.zoneName || ''),
      unit.others.length ? t('same device as {names}', { names: escapeHtml(unit.others.map(function (d) { return d.name; }).join(', ')) }) : null,
      nameCount[unit.name] > 1 ? t('same name as another device - id {id}', { id: escapeHtml(String(unit.id).slice(0, 8)) }) : null,
      t('last seen {when}', { when: formatLastSeen(unit.lastSeenAt) }),
      showApp && unit.ownerUri ? t('app {app}', { app: escapeHtml(appLabel(unit.ownerUri)) }) : null,
      !unit.available && unit.unavailableMessage ? escapeHtml(unit.unavailableMessage) : null
    ]);
    if (!unit.available) row.classList.add('unavailable-row');
    var target = watchdog ? { id: watchdog.deviceId, name: watchdog.name || unit.name } : unit.main;
    var actionButtons = [actionLink(watchdog ? t('Edit watchdog') : t('Add watchdog'), function () { openAvailabilityWatchdogForm(target, watchdog); })];
    if (watchdog) {
      actionButtons.push(actionLink(t('Remove watchdog'), function () {
        confirmAction(t('Stop watching "{name}" for availability?', { name: target.name }), function () {
          api('DELETE', '/availability-watchdogs/' + target.id).then(page.loadAll).catch(showError);
        });
      }, true));
    } else {
      // Off: the unit moves to the ignored ones and the scan leaves it out.
      actionButtons.unshift(trackSwitch(!unit.ignored, false, t('Check this device in the scan'), function (on) { setExclusion(unit, !on); }));
      if (showApp && !unit.ignored && unit.ownerUri) actionButtons.push(ignoreAppLink(unit.ownerUri));
    }
    row.appendChild(entityActions(actionButtons));
    return row;
  }
  function ignoreAppLink(uri) {
    return actionLink(t('Ignore app'), function (event) {
      event.preventDefault(); // inside an app's heading the click must not open the group too
      confirmAction(t('Ignore every device of the app "{app}"?', { app: appLabel(uri) }), function () { setAppExclusion(uri, true); });
    });
  }

  // An app's own silence limit, for devices that are quiet for long stretches (solar panels at night).
  function appHoursRow(uri) {
    var row = document.createElement('label');
    row.className = 'app-row';
    row.appendChild(document.createTextNode(t('Hours of silence before this app\'s devices count as not reporting (empty = the default)')));
    var hours = document.createElement('input');
    hours.type = 'number';
    hours.min = '1';
    hours.className = 'app-hours';
    hours.placeholder = String(availabilityDefaults.defaultThresholdHours);
    hours.value = (lastScan && lastScan.appHours && lastScan.appHours[uri]) || '';
    hours.addEventListener('change', function () { setAppHours(uri, hours.value); });
    row.appendChild(hours);
    return row;
  }

  // A closed section that draws its rows when it is opened: a house with 300 devices opens to a short page.
  function foldedSection(key, title, note, action, fill) {
    var details = document.createElement('details');
    details.className = 'fold';
    var summary = document.createElement('summary');
    var name = document.createElement('span');
    name.className = 'fold-title';
    name.textContent = title;
    var meta = document.createElement('span');
    meta.className = 'fold-note';
    meta.textContent = note;
    var text = document.createElement('span');
    text.className = 'fold-text';
    text.appendChild(name);
    text.appendChild(meta);
    summary.appendChild(text);
    if (action) summary.appendChild(action);
    details.appendChild(summary);
    var filled = false;
    function open() { if (!filled) { filled = true; fill(details); } }
    if (openSections[key]) { details.open = true; open(); }
    summary.addEventListener('click', function (event) {
      if (event.defaultPrevented) return;
      openSections[key] = !details.open;
      if (!details.open) open();
    });
    return details;
  }

  // A watchdog whose device is gone from Homey: nothing to show but its name, and a way to remove it.
  function missingWatchdogRow(w) {
    var row = entityRow(escapeHtml(w.name) + ' <span class="badge badge-danger">' + t('Not found') + '</span>', [escapeHtml(w.zoneName || ''), t('watchdog {hours}h', { hours: w.thresholdHours })]);
    row.appendChild(entityActions([actionLink(t('Remove watchdog'), function () {
      api('DELETE', '/availability-watchdogs/' + w.deviceId).then(page.loadAll).catch(showError);
    }, true)]));
    return row;
  }

  function countNote(units) {
    var channels = units.reduce(function (sum, unit) { return sum + unit.channels.length; }, 0);
    var note = t(units.length === 1 ? '{n} device' : '{n} devices', { n: units.length });
    return channels > units.length ? note + ' (' + t('{n} channels', { n: channels }) + ')' : note;
  }

  // From what needs a look to what does not: watchdogs of missing devices, problems, devices with a watchdog, then every
  // other device folded by app, the ones that never reported, and the ignored ones. A search or a tapped tile gives a plain list.
  function renderAvailability(devices, watchdogs) {
    lastAvailabilityDevices = devices;
    lastAvailabilityWatchdogs = watchdogs;
    var container = document.getElementById('availability-body');
    var missing = (watchdogs || []).filter(function (w) { return w.missing; });
    document.getElementById('availability-cleanup-btn').classList.toggle('hidden', !missing.length);
    if (!devices.length) { renderEmptyList(container, page.deviceListLoading ? t('Loading devices...') : t('No devices found.')); return; }
    var watchdogByDeviceId = {};
    (watchdogs || []).forEach(function (w) { watchdogByDeviceId[w.deviceId] = w; });
    var nameCount = {};
    readAppNames(devices);
    var units = toUnits(devices);
    var entries = []; // a unit with a watchdog on two of its channels is there twice, so each can be edited and removed
    units.forEach(function (unit) {
      nameCount[unit.name] = (nameCount[unit.name] || 0) + 1;
      var own = unit.channels.map(function (d) { return watchdogByDeviceId[d.id]; }).filter(Boolean);
      (own.length ? own : [null]).forEach(function (watchdog) { entries.push(Object.assign(judge(Object.assign({}, unit), watchdog), { watchdog: watchdog })); });
    });
    var isActive = function (u) { return u.watchdog || !u.ignored; };
    renderTiles(entries.filter(isActive));

    var query = availabilityFilterEl.value.trim().toLowerCase();
    var kind = availabilityKindEl.value;
    var shown = entries.filter(function (u) {
      if (kind && !u.channels.some(function (d) { return kindOf(d) === kind; })) return false;
      return !query || u.channels.some(function (d) { return d.name.toLowerCase().indexOf(query) !== -1; }) || appLabel(u.ownerUri).toLowerCase().indexOf(query) !== -1;
    }).sort(byAvailabilityRisk);
    if (scanFilter) {
      shown = shown.filter(function (u) {
        return isActive(u) && (scanFilter === 'battery' ? u.lowBattery : (scanFilter === 'ok' ? u.status === 'ok' && !u.lowBattery : u.status === scanFilter));
      });
    }
    if (!shown.length) { renderEmptyList(container, query ? t('No devices match "{query}".', { query: escapeHtml(query) }) : t('No devices found.')); return; }

    container.innerHTML = '';
    function appendSection(title) {
      var heading = document.createElement('div');
      heading.className = 'entity-section';
      heading.textContent = title;
      container.appendChild(heading);
    }
    function appendRows(target, list, showApp) {
      list.forEach(function (unit) { target.appendChild(availabilityRow(unit, unit.watchdog, nameCount, showApp)); });
    }
    if (query || (scanFilter && scanFilter !== 'ok')) { appendRows(container, shown, true); return; }

    var watched = shown.filter(function (u) { return u.watchdog; });
    var problems = shown.filter(function (u) { return !u.watchdog && !u.ignored && u.problem; });
    var quiet = shown.filter(function (u) { return !u.watchdog && !u.ignored && !u.problem; });
    var ignored = shown.filter(function (u) { return !u.watchdog && u.ignored; });
    if (missing.length && !scanFilter && !kind) {
      appendSection(t('Device no longer in Homey ({n})', { n: missing.length }));
      missing.forEach(function (w) { container.appendChild(missingWatchdogRow(w)); });
    }
    if (problems.length) appendSection(t('Needs attention ({n})', { n: problems.length }));
    appendRows(container, problems, true);
    if (watched.length) appendSection(t('Watched by a watchdog ({n})', { n: watched.length }));
    appendRows(container, watched, true);

    var apps = {};
    quiet.filter(function (u) { return u.status === 'ok'; }).forEach(function (u) { (apps[u.ownerUri] = apps[u.ownerUri] || []).push(u); });
    var uris = Object.keys(apps).sort(byAppLabel);
    if (uris.length) appendSection(t('Working, by app'));
    uris.forEach(function (uri) {
      var limit = (lastScan && lastScan.appHours && lastScan.appHours[uri]) || 0;
      container.appendChild(foldedSection('app ' + uri, appLabel(uri) || t('Other'), countNote(apps[uri]) + (limit ? ' · ' + t('limit {hours} h', { hours: limit }) : ''), uri ? ignoreAppLink(uri) : null, function (body) {
        if (uri) body.appendChild(appHoursRow(uri));
        appendRows(body, apps[uri].sort(byName), false);
      }));
    });
    var never = quiet.filter(function (u) { return u.status === 'never'; });
    if (never.length) container.appendChild(foldedSection('never', t('No report yet'), countNote(never), null, function (body) { appendRows(body, never, true); }));
    if (ignored.length) {
      container.appendChild(foldedSection('ignored', t('Ignored'), countNote(ignored), null, function (body) {
        var byApp = {};
        ignored.forEach(function (u) { if (excludedAppIds[u.ownerUri]) (byApp[u.ownerUri] = byApp[u.ownerUri] || []).push(u); });
        Object.keys(byApp).sort(byAppLabel).forEach(function (uri) {
          var row = entityRow(escapeHtml(appLabel(uri)), [countNote(byApp[uri])]);
          row.appendChild(entityActions([actionLink(t('Include app'), function () { setAppExclusion(uri, false); })]));
          body.appendChild(row);
        });
        appendRows(body, ignored.filter(function (u) { return !excludedAppIds[u.ownerUri]; }), true);
      }));
    }
  }

  page.setAvailabilityData = function (defaults, scan) { availabilityDefaults = defaults; lastScan = scan; };
  page.redrawAvailability = function (devices) { renderAvailability(devices, lastAvailabilityWatchdogs || []); };
  page.lastAvailabilityDevices = function () { return lastAvailabilityDevices; };
  page.renderAvailability = renderAvailability;
  page.renderScanStatus = renderScanStatus;
}
