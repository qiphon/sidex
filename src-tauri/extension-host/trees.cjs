'use strict';

// Elements are owned by the provider. Only send stable handles to the UI.
function createTreeView(host, Emitter, request, viewId, options) {
  const provider = options.treeDataProvider;
  const owner = host._currentActivatingExtension;
  const descriptor = { viewId, canSelectMany: !!options.canSelectMany };
  if (host._treeProviders.has(viewId)) throw new Error('Duplicate tree provider: ' + viewId);
  const selection = new Emitter(), visibility = new Emitter(), expand = new Emitter(), collapse = new Emitter(), checkbox = new Emitter();
  const elements = new Map(), handles = new Map(), parents = new Map();
  let visible = false, selected = [];
  const props = { title: viewId, message: '', description: '', badge: undefined };

  function forget(parent) {
    for (const [id, value] of parents) {
      if (value !== parent) continue;
      forget(id);
      handles.delete(elements.get(id));
      elements.delete(id);
      parents.delete(id);
    }
  }

  const changed = provider.onDidChangeTreeData?.(element => {
    host.emit('event', { type: 'treeRefresh', viewId, handle: handles.get(element) });
  });
  const tree = {
    descriptor,
    async children(parentHandle) {
      const children = await provider.getChildren(elements.get(parentHandle)) || [];
      const items = await Promise.all(children.map(element => provider.getTreeItem(element)));
      forget(parentHandle);
      return items.map((item, i) => {
        const handle = item.id == null ? (parentHandle || '') + '/' + i : 'id:' + item.id;
        if (elements.has(handle)) throw new Error('Duplicate tree item id: ' + item.id);
        elements.set(handle, children[i]);
        handles.set(children[i], handle);
        parents.set(handle, parentHandle);
        const icon = item.iconPath;
        return {
          handle, parentHandle,
          label: typeof item.label === 'string' ? { label: item.label } : item.label,
          collapsibleState: item.collapsibleState || 0,
          description: item.description, resourceUri: item.resourceUri, tooltip: item.tooltip,
          accessibilityInformation: item.accessibilityInformation, contextValue: item.contextValue,
          themeIcon: icon?.id ? icon : undefined,
          icon: icon?.light || (icon?.scheme ? icon : undefined), iconDark: icon?.dark,
          checkbox: item.checkboxState == null ? undefined : { isChecked: (item.checkboxState.state ?? item.checkboxState) === 1, tooltip: item.checkboxState.tooltip },
          command: item.command && {
            id: item.command.command,
            title: item.command.title,
            arguments: item.command.arguments?.map(arg => {
              // A provider can pass a circular element to its own command.
              const id = handles.get(arg);
              return id && host._commands.has(item.command.command) ? { $treeViewId: viewId, $treeItemHandle: id } : arg;
            }),
          },
        };
      });
    },
    element: handle => elements.get(handle),
    notify({ event, value }) {
      if (event === 'visibility') { visible = value; visibility.fire({ visible }); }
      if (event === 'selection') { selected = value.map(id => elements.get(id)); selection.fire({ selection: selected }); }
      if (event === 'expand') expand.fire({ element: elements.get(value) });
      if (event === 'collapse') collapse.fire({ element: elements.get(value) });
      if (event === 'checkbox') checkbox.fire({ items: value.map(([id, state]) => [elements.get(id), state]) });
    },
  };
  host._treeProviders.set(viewId, tree);
  host.emit('event', { type: 'createTreeView', ...descriptor });
  const view = {
    get selection() { return selected; },
    get visible() { return visible; },
    onDidChangeSelection: selection.event, onDidChangeVisibility: visibility.event,
    onDidExpandElement: expand.event, onDidCollapseElement: collapse.event, onDidChangeCheckboxState: checkbox.event,
    async reveal(element, options = {}) {
      // Opening a hidden view causes its root children to be requested.
      await request('treeOpen', { viewId, focus: !!options.focus });
      if (element === undefined) return;
      const path = [];
      const seen = new Set();
      while (element != null) {
        if (seen.has(element)) throw new Error('Circular tree item parent');
        seen.add(element);
        path.unshift(element);
        if (handles.has(element)) {
          const parent = parents.get(handles.get(element));
          element = parent === undefined ? undefined : elements.get(parent);
        } else {
          if (!provider.getParent) throw new Error('TreeDataProvider.getParent is required to reveal unloaded elements');
          element = await provider.getParent(element);
        }
      }
      for (let i = 0; i < path.length; i++) {
        const handle = handles.get(path[i]);
        if (!handle) throw new Error('Tree item not found in ' + viewId);
        await request('treeViewReveal', { viewId, handle, options: i === path.length - 1 ? options : { expand: true, select: false } });
      }
    },
    dispose() {
      if (host._treeProviders.get(viewId) !== tree) return;
      host._treeProviders.delete(viewId);
      owner?.registrations?.delete(view);
      changed?.dispose();
      for (const emitter of [selection, visibility, expand, collapse, checkbox]) emitter.dispose();
      host.emit('event', { type: 'treeDispose', viewId });
    },
  };
  for (const key of Object.keys(props)) Object.defineProperty(view, key, {
    get() { return props[key]; },
    set(value) {
      props[key] = value;
      descriptor[key] = value ?? null;
      host.emit('event', { type: 'treeViewUpdate', viewId, [key]: value ?? null });
    },
  });
  owner?.registrations?.add(view);
  return view;
}

module.exports = { createTreeView };
