/* Stored plain-text emails can be read even while Outlook is closed. */
window.StoryRelatedEmails = {
  async mount(root, issueKey) {
    root.className = 'sv-card oi-related';
    const title = document.createElement('h2'); title.textContent = 'Related Emails'; root.append(title);
    try {
      const response = await fetch('/api/outlook/related', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ issueKey }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load related emails.');
      if (!root.isConnected) return;
      title.textContent = `Related Emails (${result.emails.length})`;
      if (!result.emails.length) { const empty = document.createElement('p'); empty.textContent = 'Select an email in Classic Outlook and run Send to PI Planner to link it here.'; root.append(empty); }
      for (const email of result.emails) {
        const article = document.createElement('article'), subject = document.createElement('h3'), from = document.createElement('p');
        subject.textContent = email.subject || '(No subject)';
        from.textContent = `From: ${email.senderName || email.sender}${email.senderName && email.sender ? ' <' + email.sender + '>' : ''} · ${email.receivedDate}`;
        const details = document.createElement('details'), summary = document.createElement('summary'), body = document.createElement('pre');
        summary.textContent = 'View Email'; body.textContent = email.body;
        details.append(summary, body); article.append(subject, from, details);
        if (email.jiraKeys.length > 1) {
          const links = document.createElement('p'); links.append('Also mentioned: ');
          for (const key of email.jiraKeys.filter(key => key !== issueKey)) {
            const link = document.createElement('a'); link.href = '/story/' + encodeURIComponent(key); link.textContent = key;
            links.append(link, ' ');
          }
          article.append(links);
        }
        root.append(article);
      }
    } catch (error) { const message = document.createElement('p'); message.textContent = error.message; root.append(message); }
  }
};
