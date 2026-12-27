'use strict';
// What PI Planner Desktop's notifications say, and when each is due. Only refreshes you run and the
// sprint calendar cause them; the text holds counts and team, basket and sprint names, never values.

const DAY = 24 * 60 * 60 * 1000;
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

function localDay(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDays(day, count) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + count);
  return localDay(d);
}

function refreshNotice(preview, notifications) {
  if (!preview) return null;
  const label = preview.label || [preview.team, preview.basket].filter(Boolean).join(' · ') || 'Your team';
  const parts = [];
  if (notifications.departures && preview.departures > 0) parts.push(`${plural(preview.departures, 'story', 'stories')} left the basket`);
  if (notifications.dependencyWarnings && preview.dependencyWarnings > 0) parts.push(plural(preview.dependencyWarnings, 'dependency warning', 'dependency warnings'));
  if (parts.length) return { title: 'Refresh ready to review', body: `${label} finished refreshing: ${parts.join(' and ')}.` };
  if (notifications.refreshReady) return { title: 'Refresh ready to review', body: `${label} finished refreshing.` };
  return null;
}

function calendarNotices(schedule, today, notifications, notified) {
  if (!notifications.sprintCalendar || !Array.isArray(schedule)) return [];
  const tomorrow = addDays(today, 1);
  const seen = new Set(notified || []);
  const due = [];
  for (const sprint of schedule) {
    if (!sprint || !sprint.stage) continue;
    if (sprint.gregorianEnd === today) due.push({ key: `end:${sprint.stage}`, title: `Sprint ${sprint.stage} ends today`, body: 'Open Sprint view to review the sprint.', open: 'sprint' });
    if (sprint.gregorianStart === tomorrow) due.push({ key: `start:${sprint.stage}`, title: `Sprint ${sprint.stage} starts tomorrow`, body: 'Open Sprint view to see the plan.', open: 'sprint' });
  }
  return due.filter((notice) => !seen.has(notice.key));
}

function reminderNotice(status, now, notifications, lastReminderDay) {
  if (!notifications.unappliedReminder || !status || !status.connected || !(status.unapplied > 0)) return null;
  const since = Date.parse(status.unappliedSince || '');
  const today = localDay(now);
  if (!Number.isFinite(since) || now - since < DAY || lastReminderDay === today) return null;
  const count = status.unapplied;
  return {
    key: today,
    title: 'Unapplied edits in your drafts',
    body: `${count === 1 ? '1 edit is' : `${count} edits are`} not applied to Jira yet. They stay saved in your drafts, and only you can see them.`,
  };
}

function pausedUntil(choice, now) {
  if (choice === 'hour') return now + 60 * 60 * 1000;
  if (choice === 'tomorrow') {
    const next = new Date(now);
    next.setDate(next.getDate() + 1);
    next.setHours(8, 0, 0, 0);
    return next.getTime();
  }
  return 0;
}

function isPaused(until, now) {
  return Number(until) > now;
}

module.exports = { localDay, refreshNotice, calendarNotices, reminderNotice, pausedUntil, isPaused };
