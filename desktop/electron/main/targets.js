'use strict';
// Where --open=<name> goes (jump list, tray, notifications), and the taskbar jump list's tasks.

const PATHS = {
  planning: '/planner.html?view=Planning',
  sprint: '/planner.html?view=Sprint',
  home: '/',
};

function openUrl(name, origin) {
  return Object.prototype.hasOwnProperty.call(PATHS, name) ? `${origin}${PATHS[name]}` : null;
}

const TASKS = [
  ['new-window', 'New window', 'Open another PI Planner window'],
  ['quick-find', 'Quick find', 'Find a story in PI Planner'],
  ['planning', 'Planning', 'Open Planning in PI Planner'],
  ['sprint', 'Sprint view', 'Open Sprint view in PI Planner'],
  ['jarvis', 'Jarvis', 'Open Jarvis Assistant'],
];

function jumpTasks({ exe, appPath, icon, temporary = false }) {
  // The temporary version has no Sprint view.
  return TASKS.filter(([name]) => !(temporary && name === 'sprint')).map(([name, title, description]) => ({
    program: exe,
    arguments: appPath ? `"${appPath}" --open=${name}` : `--open=${name}`,
    iconPath: icon,
    iconIndex: 0,
    title,
    description,
  }));
}

module.exports = { openUrl, jumpTasks };
