/*---------------------------------------------------------------------------------------------
 *  SideX - A fast, native code editor
 *  Copyright (c) Siden Technologies, Inc. MIT Licensed.
 *--------------------------------------------------------------------------------------------*/

// Retain a complete static entry for consumers outside the desktop loader.
import { registerCommonServices } from './workbench.core.main.js';
import './workbench.views.main.js';

//#region --- workbench contributions

// Debug
import './contrib/debug/browser/debug.contribution.js';
import './contrib/debug/browser/debugEditorContribution.js';
import './contrib/debug/browser/breakpointEditorContribution.js';
import './contrib/debug/browser/callStackEditorContribution.js';
import './contrib/debug/browser/repl.js';
import './contrib/debug/browser/debugViewlet.js';

// Markers
import './contrib/markers/browser/markers.contribution.js';

// Commands
import './contrib/commands/common/commands.contribution.js';

// URL Support
import './contrib/url/browser/url.contribution.js';

// Webview
import './contrib/webview/browser/webview.contribution.js';
import './contrib/webviewPanel/browser/webviewPanel.contribution.js';
import './contrib/webviewView/browser/webviewView.contribution.js';

// Image Preview
import './contrib/imagePreview/browser/imagePreview.contribution.js';

// Extensions Management
import './contrib/extensions/browser/extensions.contribution.js';
import './contrib/extensions/browser/extensionsViewlet.js';

// Output View
import './contrib/output/browser/output.contribution.js';
import './contrib/output/browser/outputView.js';

// Terminal
import './contrib/terminal/terminal.all.js';

// External terminal
import './contrib/externalTerminal/browser/externalTerminal.contribution.js';

// Tasks
import './contrib/tasks/browser/task.contribution.js';

// Markdown
import './contrib/markdown/browser/markdown.contribution.js';

// Keybindings Contributions
import './contrib/keybindings/browser/keybindings.contribution.js';

// Snippets
import './contrib/snippets/browser/snippets.contribution.js';

// Formatter Help
import './contrib/format/browser/format.contribution.js';

// Folding
import './contrib/folding/browser/folding.contribution.js';

// Limit Indicator
import './contrib/limitIndicator/browser/limitIndicator.contribution.js';

// Themes
import './contrib/themes/browser/themes.contribution.js';

// Language Status
import './contrib/languageStatus/browser/languageStatus.contribution.js';

// Workspace
import './contrib/workspace/browser/workspace.contribution.js';

// Workspaces
import './contrib/workspaces/browser/workspaces.contribution.js';

// Accessibility Signals
import './contrib/accessibilitySignals/browser/accessibilitySignal.contribution.js';

// Opener
import './contrib/opener/browser/opener.contribution.js';

// Word Wrap Toggle
import './contrib/codeEditor/browser/toggleWordWrap.js';

// Null stubs for stripped services
import '../editor/browser/services/renameSymbolTrackerService.js';

//#endregion

registerCommonServices();

// Desktop navigation and settings
import './contrib/callHierarchy/browser/callHierarchy.contribution.js';
import './contrib/typeHierarchy/browser/typeHierarchy.contribution.js';
import './contrib/codeEditor/browser/outline/documentSymbolsOutline.js';
import './contrib/outline/browser/outline.contribution.js';
import './contrib/languageDetection/browser/languageDetection.contribution.js';
import './contrib/userDataProfile/browser/userDataProfile.contribution.js';
import './contrib/notebook/browser/notebook.contribution.js';
