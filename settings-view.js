import { escapeHTML as esc } from './engine.js';

export const executionDescription = execution => execution === 'auto'
  ? '未单独设置的规则和分组，自动触发时应用修改并保存；手动检测先展示结果。仅提示项、冲突项仍需审阅。'
  : '未单独设置的规则和分组，检测后先展示结果，由你选择并应用。';

function formatShortTime(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const match = iso.match(/T(\d{2}:\d{2}:\d{2})/);
  return match ? match[1] : iso.slice(0, 19).replace('T', ' ');
}

function renderErrorLogGroup(title, entries) {
  if (!entries?.length) return '';
  const items = entries.map(entry => {
    const shortTime = formatShortTime(entry.time);
    const metaText = entry.meta && Object.keys(entry.meta).length ? JSON.stringify(entry.meta) : '';
    return `<details class="tr-error-log-item">
      <summary class="tr-error-log-summary">
        <span class="tr-error-log-time">${esc(shortTime)}</span>
        <span class="tr-error-log-source">${esc(entry.source)}</span>
        <span class="tr-error-log-msg">${esc(entry.message || entry.name)}</span>
      </summary>
      <div class="tr-error-log-detail">
        <p class="tr-meta">${esc(entry.name)}${entry.time ? ` · ${esc(entry.time)}` : ''}</p>
        ${metaText ? `<p class="tr-error-log-meta">${esc(metaText)}</p>` : ''}
        ${entry.stack ? `<pre class="tr-error-log-stack">${esc(entry.stack)}</pre>` : ''}
      </div>
    </details>`;
  }).join('');
  return `<div class="tr-error-log-group"><h4 class="tr-error-log-group-title">${esc(title)}（${entries.length}）</h4>${items}</div>`;
}

function renderErrorLogSection(errorLog, glyph) {
  const open = Boolean(errorLog?.open);
  const snapshot = errorLog?.snapshot ?? null;
  const totalCount = snapshot?.totalCount ?? 0;
  const copyFallbackText = errorLog?.copyFallbackText || '';
  const currentEntries = snapshot?.current?.entries ?? [];
  const previousEntries = snapshot?.previous?.entries ?? [];
  const panel = open ? `<div class="tr-error-log-panel">
    <p class="tr-meta tr-setting-help">仅记录运行异常，保留本次与上次刷新前日志。</p>
    <div class="tr-error-log-actions">
      <button type="button" class="tr-primary" data-action="copy-error-log" ${totalCount === 0 ? 'disabled' : ''}>一键复制</button>
      <button type="button" class="tr-delete" data-action="clear-error-log" ${totalCount === 0 ? 'disabled' : ''}>清空</button>
    </div>
    ${copyFallbackText ? `<div class="tr-error-log-fallback"><textarea class="tr-error-log-copybox" readonly aria-label="报错日志复制文本框">${esc(copyFallbackText)}</textarea></div>` : ''}
    ${totalCount === 0 ? '<p class="tr-meta tr-error-log-empty">暂无报错记录。</p>' : `${renderErrorLogGroup('本次运行', currentEntries)}${renderErrorLogGroup('上次刷新前', previousEntries)}`}
  </div>` : '';
  return `<section class="tr-settings-section tr-error-log-section" aria-labelledby="tr-error-log-title">
    <button type="button" id="tr-error-log-title" class="tr-error-log-toggle" data-action="toggle-error-log" aria-expanded="${open}">
      <span>报错日志</span>
      <span class="tr-record-chevron">${glyph('chevron-down')}</span>
    </button>
    ${panel}
  </section>`;
}

export function renderSettingsView(s, { legend, slider, glyph, showIncludeUser = false, errorLog = null }) {
  const select = (id, options, value, attrs = '') => `<span class="tr-setting-select"><select id="${id}" ${attrs}>${options.map(([v, text]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${text}</option>`).join('')}</select><svg class="tr-select-arrow" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="m2 4 4 4 4-4"/></svg></span>`;
  const field = (id, label, control, description = '', className = '') => `<div class="tr-setting ${className}"><label for="${id}">${label}</label><div class="tr-setting-control">${control}</div>${description ? `<p class="tr-meta tr-setting-help">${description}</p>` : ''}</div>`;
  const toggle = (id, label, checked, description = '') => `<div class="tr-setting-block"><label class="tr-setting tr-setting-toggle tr-plugin-switch"><span>${label}</span><span class="tr-setting-control"><input type="checkbox" role="switch" id="${id}" ${checked ? 'checked' : ''}></span></label>${description ? `<p class="tr-meta tr-setting-help">${description}</p>` : ''}</div>`;
  const iu = s.includeUserMessages ?? {};
  const includeUserRow = showIncludeUser
    ? `<div class="tr-setting-block"><div class="tr-setting"><span id="tr-include-user-label">包含用户消息</span><div class="tr-setting-control tr-include-user-group" role="group" aria-labelledby="tr-include-user-label">${[['single', '当前楼层'], ['batch', '批量审查'], ['cleanup', '清理标签']].map(([key, text]) => `<label class="tr-include-user-item"><input type="checkbox" data-include-user="${key}" ${iu[key] ? 'checked' : ''}><span>${text}</span></label>`).join('')}</div></div><p class="tr-meta tr-setting-help">勾选后对应功能可选择和手动修订用户消息；自动检测仍仅处理 AI 回复。</p></div>`
    : '';
  return `<div class="tr-settings">
    <section class="tr-settings-section" aria-labelledby="tr-running-title">
      <h3 id="tr-running-title" tabindex="-1">运行设置</h3>
      ${toggle('tr-plugin-enabled', '启用插件', s.enabled !== false)}
      ${toggle('tr-auto', '自动检测', s.autoScan, '开启后，在 AI 回复完成时执行规则；关闭后仍可手动检测。')}
      ${toggle('tr-character-revision', '启用角色修订', s.characterRevisionEnabled !== false, '开启后在面板顶部显示「角色」入口，用于手动检测角色卡、世界书与 User 人设；关闭后隐藏入口，不影响已有角色规则。')}
      ${toggle('tr-history-detection', '显示逐楼层检测入口', s.historyDetection !== false, '开启后显示每层检测图标；关闭后隐藏，不影响自动检测。')}
      ${toggle('tr-collapse-blank-lines', '删段后合并多余空行', s.collapseBlankLines !== false, '删除整段内容后，自动合并该处多出来的空白行，保留正常段落间距；不影响未改动区域。')}
      ${includeUserRow}
      ${field('tr-rule-execution', '默认处理方式', select('tr-rule-execution', [['review', '人工审查'], ['auto', '自动应用']], s.ruleExecution ?? 'review', 'aria-describedby="tr-execution-help"'), `<span id="tr-execution-help" role="status">${executionDescription(s.ruleExecution)}</span>`, 'tr-setting-execution')}
    </section>
    <section class="tr-settings-section" aria-labelledby="tr-scope-title">
      <h3 id="tr-scope-title">检测范围</h3>
      <div class="tr-scope-entries">
        <button type="button" data-scope="extract">标签提取 <span>${s.extractEnabled && s.extractTags.length ? s.extractTags.length + ' 个' : '全文'} ›</span></button>
        <button type="button" data-scope="exclude">内容排除 <span>${s.excludeEnabled ? s.excludeRules.length + ' 条' : '关闭'} ›</span></button>
      </div>
    </section>
    <section class="tr-settings-section" aria-labelledby="tr-appearance-title">
      <h3 id="tr-appearance-title">界面外观</h3>
      ${field('tr-appearance', '界面美化', select('tr-appearance', [['minimal', '极简'], ['paper', '暖纸'], ['mist', '青雾'], ['lavender', '淡紫']], s.appearance))}
      <div class="tr-setting"><span id="tr-theme-label">显示模式</span><div class="tr-setting-control tr-themes" role="group" aria-labelledby="tr-theme-label">${[['light', '日间'], ['dark', '夜间']].map(([value, text]) => `<button type="button" data-theme="${value}" aria-pressed="${s.theme === value}">${text}</button>`).join('')}</div></div>
      ${slider('tr-opacity', '背景透明度', s.transparency)}
      <p class="tr-meta tr-setting-help">透明度只影响外层背景；文字、输入框和内容区域保持清晰。</p>
      ${field('tr-palette', '修订配色', select('tr-palette', [['classic', '经典'], ['soft', '柔和'], ['vivid', '鲜明']], s.palette))}
      <div class="tr-palette-preview" aria-label="修订配色预览">${legend()}<p class="tr-sentence">他的神情<del>极其</del><ins>十分</ins>冷漠。<br>他<mark>像丢了魂一样</mark>愣在原地。</p></div>
      <div class="tr-launcher-group">
        ${toggle('tr-launcher-enabled', '显示悬浮球', s.showLauncher)}
        ${s.showLauncher ? `${field('tr-launcher-color', '图标颜色', `${select('tr-launcher-color', [['theme', '跟随美化'], ['graphite', '石墨'], ['blue', '浅蓝'], ['sage', '鼠尾草'], ['lavender', '淡紫'], ['sand', '奶茶']], s.launcherColor)}<span class="tr-launcher-preview" data-launcher-preview aria-label="悬浮球预览">${glyph('pencil')}</span>`, '', 'tr-setting-launcher-color')}${slider('tr-launcher-opacity', '图标透明度', s.launcherTransparency)}` : ''}
      </div>
    </section>
    ${renderErrorLogSection(errorLog, glyph)}
  </div>`;
}
