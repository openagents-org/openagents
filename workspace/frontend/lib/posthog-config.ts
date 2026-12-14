import { bridgedHosts } from './auth-bridge';

// Keep routine product measurements, without collecting every UI interaction.
// Replay sampling and minimum duration are managed in the project's settings.
export const WORKSPACE_ANALYTICS_CONFIG = {
  person_profiles: 'identified_only',
  capture_pageview: 'history_change',
  capture_pageleave: false,
  autocapture: false,
  capture_dead_clicks: false,
  rageclick: false,
  capture_performance: false,
  enable_recording_console_log: false,
} as const;

const JAM_HOSTS = JSON.stringify(bridgedHosts());

// Jam pages carry credentials in the address (the owner link's ?token=, the
// setup link's #fragment) and show things not shared yet (draft excerpts,
// local file previews). Nothing from them is sent, replays included. Elsewhere
// every captured URL-like property (current URL, referrers, session entry and
// previous pageview, person $set/$set_once copies) loses credential parameters
// and the fragment, and link tokens in the path become ":token".
export const JAM_PRIVACY_FILTER = `function (event) {
  if (!event) return event;
  // The sign-in bridge is a hidden frame on our Jam pages, not a page anybody opened.
  if (window.location.pathname === '/auth/bridge') return null;
  // Every page on the Jam host is a Jam page (its addresses are /<token>, /own/<slug>, /setup).
  function isJam(path) { return path === '/jam' || path.indexOf('/jam/') === 0 || ${JAM_HOSTS}.indexOf(window.location.hostname) !== -1; }
  if (isJam(window.location.pathname)) {
    if (typeof window.__oaJamRecordingSync === 'function') window.__oaJamRecordingSync();
    return null;
  }
  var SECRET_PARAMS = ['token', 'ct', 'code', 'state'];
  var URL_KEY = /url|referrer|pathname|href/i;
  function maskPath(path) {
    var parts = path.split('/');
    for (var i = 1; i < parts.length - 1; i++) {
      var seg = parts[i], next = parts[i + 1];
      var at = -1;
      if (seg === 'jam') at = next === 'own' ? i + 2 : (next === 'setup' ? -1 : i + 1);
      else if (seg === 'share') at = (next === 'file' || next === 'artifact') ? i + 2 : i + 1;
      else if (seg === 'invite') at = i + 1;
      if (at > 0 && at < parts.length && parts[at]) { parts[at] = ':token'; break; }
    }
    return parts.join('/');
  }
  function clean(value, asPath) {
    if (!/^(https?:)?\\/\\//i.test(value) && value.charAt(0) !== '/') return value;
    try {
      var url = new URL(value, window.location.origin);
      url.hash = '';
      SECRET_PARAMS.forEach(function (name) { url.searchParams.delete(name); });
      url.pathname = maskPath(url.pathname);
      if (asPath) return url.pathname;
      return value.charAt(0) === '/' && value.charAt(1) !== '/' ? url.pathname + url.search : url.toString();
    } catch (e) { return '[removed]'; }
  }
  function scrub(obj) {
    if (!obj || typeof obj !== 'object') return;
    Object.keys(obj).forEach(function (key) {
      var value = obj[key];
      if (key === '$set' || key === '$set_once') scrub(value);
      else if (typeof value === 'string' && URL_KEY.test(key)) obj[key] = clean(value, /pathname/i.test(key));
    });
  }
  var props = event.properties || {};
  if (event.event === '$snapshot') {
    var data = props.$snapshot_data;
    var items = Array.isArray(data) ? data : [data];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var href = item && item.type === 4 && item.data && item.data.href;
      if (typeof href === 'string') {
        try { if (isJam(new URL(href, window.location.origin).pathname)) return null; } catch (e) { return null; }
      }
    }
  }
  scrub(props);
  scrub(event.$set);
  scrub(event.$set_once);
  return event;
}`;

// Replay buffers DOM changes and flushes them later, so dropping $snapshot by
// the page at flush time is not enough: recording stops on entering a Jam page
// and resumes on leaving it, only if it was running before.
export const JAM_RECORDING_GUARD = `(function () {
  var paused = false;
  function sync(instance) {
    var ph = instance && typeof instance === 'object' && instance.stopSessionRecording ? instance : window.posthog;
    if (!ph || typeof ph.stopSessionRecording !== 'function') return;
    var path = window.location.pathname;
    var onJam = path === '/jam' || path.indexOf('/jam/') === 0 || ${JAM_HOSTS}.indexOf(window.location.hostname) !== -1;
    if (onJam && !paused && ph.sessionRecordingStarted && ph.sessionRecordingStarted()) {
      ph.stopSessionRecording(); paused = true;
    } else if (!onJam && paused) {
      paused = false; ph.startSessionRecording();
    }
  }
  var history = window.history;
  if (history) ['pushState', 'replaceState'].forEach(function (name) {
    var original = history[name];
    if (typeof original !== 'function') return;
    history[name] = function () {
      var result = original.apply(this, arguments);
      sync();
      return result;
    };
  });
  if (window.addEventListener) window.addEventListener('popstate', function () { sync(); });
  window.__oaJamRecordingSync = sync;
  return sync;
})()`;

export function workspaceAnalyticsScript(
  key: string | undefined,
  apiHost: string,
  deployment: string | undefined,
): string | null {
  // NODE_ENV=production also describes preview builds and self-hosted copies.
  // Only the actual production deployment sends to the shared hosted project.
  if (!key || deployment !== 'production') return null;
  const config = { ...WORKSPACE_ANALYTICS_CONFIG, api_host: apiHost };
  return `
    if (window.location.hostname === 'workspace.openagents.org' && !navigator.webdriver) {
      !function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="init capture register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagPayload isFeatureEnabled reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures on onFeatureFlags onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey getNextSurveyStep identify setPersonProperties group resetGroups setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags reset get_distinct_id getGroups get_session_id get_session_replay_url alias set_config startSessionRecording stopSessionRecording sessionRecordingStarted captureException loadToolbar get_property getSessionProperty createPersonProfile opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing debug".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);
      var syncJamRecording = ${JAM_RECORDING_GUARD};
      posthog.init(${JSON.stringify(key)}, Object.assign(${JSON.stringify(config)}, {
        before_send: ${JAM_PRIVACY_FILTER},
        loaded: function (instance) { syncJamRecording(instance); },
      }));
    }
  `;
}
