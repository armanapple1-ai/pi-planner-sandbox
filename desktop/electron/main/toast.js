'use strict';
// Windows toast XML for PI Planner Desktop notifications. The toast and its buttons open pi-planner://
// links, which reach the running app through its single-instance lock (deep-links.js decides what they do).

const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function toastXml({ title, body, launch, actions }) {
  const start = launch ? `<toast launch="${escape(launch)}" activationType="protocol">` : '<toast>';
  const buttons = (actions || []).slice(0, 2).map((action) => (action.link
    ? `<action content="${escape(action.label)}" arguments="${escape(action.link)}" activationType="protocol"/>`
    : `<action content="${escape(action.label)}" arguments="dismiss" activationType="system"/>`)).join('');
  return `${start}<visual><binding template="ToastGeneric"><text>${escape(title)}</text><text>${escape(body)}</text></binding></visual>`
    + (buttons ? `<actions>${buttons}</actions>` : '') + '<audio silent="true"/></toast>'; // quiet, like the plain ones
}

module.exports = { toastXml };
