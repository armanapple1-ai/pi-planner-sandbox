/* PI Planner file tree: a plain-JavaScript, dependency-free tree of folders and files.
 * Usage:
 *   const tree = PIPlannerFileTree.render(container, elements, {
 *     initialSelectedId: 'page', initialExpandedIds: ['src'], onSelect: (node) => {}
 *   });
 *   tree.select(id); tree.expandAll(); tree.collapseAll(); tree.destroy();
 * Elements: { id, name, type: 'folder'|'file', children?, isSelectable? }.
 * Folders are listed first, then names in natural order. All text is set with textContent.
 */
(() => {
  'use strict';
  const collator = new Intl.Collator('en', {numeric: true, sensitivity: 'base'});
  const isFolder = node => node.type ? node.type === 'folder' : Array.isArray(node.children);
  const isSelectable = node => node.isSelectable !== false;

  function sortNodes(nodes) {
    return [...nodes].sort((a, b) => {
      const fa = isFolder(a), fb = isFolder(b);
      if (fa !== fb) return fa ? -1 : 1;
      return collator.compare(a.name, b.name);
    });
  }

  function indexNodes(nodes, parentId, map) {
    nodes.forEach(node => {
      map.set(node.id, {node, parentId});
      if (Array.isArray(node.children)) indexNodes(node.children, node.id, map);
    });
    return map;
  }

  function render(container, elements, options = {}) {
    if (!container) throw new Error('PIPlannerFileTree.render needs a container element');
    const onSelect = typeof options.onSelect === 'function' ? options.onSelect : null;
    const index = indexNodes(elements || [], null, new Map());
    const expanded = new Set(options.initialExpandedIds || []);
    let selectedId = options.initialSelectedId || null;
    let focusId = selectedId;

    const root = document.createElement('div');
    root.className = 'pi-file-tree';
    root.setAttribute('role', 'tree');
    root.setAttribute('aria-label', options.label || 'Files');
    container.replaceChildren(root);

    function visibleIds() {
      const ids = [];
      const walk = nodes => sortNodes(nodes).forEach(node => {
        ids.push(node.id);
        if (isFolder(node) && expanded.has(node.id)) walk(node.children || []);
      });
      walk(elements || []);
      return ids;
    }

    function rowFor(id) {
      return root.querySelector(`[data-tree-id="${CSS.escape(id)}"]`);
    }

    function buildNodes(nodes, level) {
      const list = document.createElement('div');
      list.setAttribute('role', 'group');
      sortNodes(nodes).forEach(node => {
        const folder = isFolder(node);
        const wrapper = document.createElement('div');
        wrapper.setAttribute('role', 'none');

        const row = document.createElement('div');
        row.className = 'pi-file-tree-row';
        row.dataset.treeId = node.id;
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-level', String(level + 1));
        row.setAttribute('aria-selected', String(selectedId === node.id));
        row.style.paddingLeft = `${level * 16 + 6}px`;
        row.tabIndex = -1;
        if (folder) row.setAttribute('aria-expanded', String(expanded.has(node.id)));
        if (selectedId === node.id) row.classList.add('is-selected');
        if (!isSelectable(node)) row.classList.add('is-disabled');

        const chevron = document.createElement('span');
        chevron.className = 'pi-file-tree-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        chevron.textContent = folder ? (expanded.has(node.id) ? '▾' : '▸') : '';

        const label = document.createElement('span');
        label.className = 'pi-file-tree-label';
        label.textContent = node.name;

        row.append(chevron, label);
        row.addEventListener('click', () => {
          focusId = node.id;
          if (folder) toggle(node.id);
          if (isSelectable(node)) select(node.id);
          else setFocusRow(node.id);
        });
        wrapper.append(row);

        if (folder && expanded.has(node.id)) {
          wrapper.append(buildNodes(node.children || [], level + 1));
        }
        list.append(wrapper);
      });
      return list;
    }

    function draw() {
      const hadFocus = root.contains(document.activeElement);
      const tree = buildNodes(elements || [], 0);
      root.replaceChildren(...tree.children);
      if (!root.childElementCount) {
        const empty = document.createElement('p');
        empty.className = 'pi-file-tree-empty';
        empty.textContent = 'No files';
        root.append(empty);
      }
      // Exactly one row is in the tab order: the focused one (roving tabindex).
      const current = rowFor(focusId) ? focusId : visibleIds()[0];
      if (current) {
        focusId = current;
        const row = rowFor(current);
        if (row) {
          row.tabIndex = 0;
          if (hadFocus) row.focus();
        }
      }
    }

    function setFocusRow(id) {
      focusId = id;
      draw();
    }

    function toggle(id) {
      if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
      draw();
    }

    function select(id) {
      const entry = index.get(id);
      if (!entry || !isSelectable(entry.node)) return;
      selectedId = id;
      focusId = id;
      draw();
      if (onSelect) onSelect(entry.node);
    }

    function move(delta) {
      const ids = visibleIds();
      const at = ids.indexOf(focusId);
      const next = ids[Math.min(ids.length - 1, Math.max(0, at + delta))];
      if (next) setFocusRow(next);
    }

    function keydown(event) {
      const id = focusId;
      const entry = id ? index.get(id) : null;
      if (!entry) return;
      const folder = isFolder(entry.node);
      switch (event.key) {
        case 'ArrowDown': move(1); break;
        case 'ArrowUp': move(-1); break;
        case 'Home': setFocusRow(visibleIds()[0]); break;
        case 'End': setFocusRow(visibleIds().at(-1)); break;
        case 'ArrowRight':
          if (folder && !expanded.has(id)) toggle(id);
          else if (folder) move(1);
          break;
        case 'ArrowLeft':
          if (folder && expanded.has(id)) toggle(id);
          else if (entry.parentId) setFocusRow(entry.parentId);
          break;
        case 'Enter':
        case ' ':
          if (folder) toggle(id);
          if (isSelectable(entry.node)) select(id);
          break;
        default: return;
      }
      event.preventDefault();
    }

    root.addEventListener('keydown', keydown);
    draw();

    return {
      select,
      expandAll() {
        index.forEach(({node}) => { if (isFolder(node)) expanded.add(node.id); });
        draw();
      },
      collapseAll() {
        expanded.clear();
        draw();
      },
      destroy() {
        root.removeEventListener('keydown', keydown);
        container.replaceChildren();
      },
    };
  }

  window.PIPlannerFileTree = {render};
})();
