const $ = selector => document.querySelector(selector);
const course = courseLocation(location.hash.slice(1));
const items = [];
const groups = [];
let selected = [];
let controller;
let zip;
let saving = false;

function checkbox(parent, label) {
  const wrapper = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'checkbox';
  wrapper.append(input, label);
  parent.append(wrapper);
  return input;
}

function bindGroup(input, children) {
  groups.push({ input, children });
  input.onchange = () => {
    for (const child of children) child.input.checked = input.checked;
    selectionChanged();
  };
}

function selectionChanged() {
  for (const { input, children } of groups) {
    const count = children.filter(child => child.input.checked).length;
    input.checked = count === children.length;
    input.indeterminate = count > 0 && !input.checked;
  }
  selected = items.filter(item => item.input.checked);
  $('#count').textContent = '已选 ' + selected.length + ' / ' + items.length;
  $('#start').disabled = !selected.length;
}

function group(parent, className, title) {
  const section = document.createElement('section');
  section.className = className;
  const heading = document.createElement('div');
  heading.className = 'group';
  const input = checkbox(heading, title);
  section.append(heading);
  parent.append(section);
  return { section, input };
}

function fileRow(parent, file) {
  const row = document.createElement('div');
  row.className = 'row';
  const input = checkbox(row, file.name);
  input.onchange = selectionChanged;
  const size = document.createElement('span');
  size.className = 'size';
  size.textContent = file.size > 0 ? formatFileSize(file.size) : '';
  const result = document.createElement('span');
  result.className = 'result';
  const retry = document.createElement('button');
  retry.className = 'retry';
  retry.textContent = '重试';
  retry.setAttribute('aria-label', '重试 ' + file.name);
  retry.hidden = true;
  const item = { file, input, row, result, retry };
  retry.onclick = () => {
    item.state = 'queued';
    run();
  };
  row.append(size, result, retry);
  parent.append(row);
  items.push(item);
  return item;
}

async function init() {
  const warnings = [];
  if (!course) throw new Error('无效课程');
  $('#course').textContent = new URL(course.origin).host + ' · 课程 ' + course.course;
  const { chapters, missing } = await loadCourse(course);
  for (const chapter of chapters) {
    const block = group($('#chapters'), 'chapter', chapter.title);
    const children = [];
    for (const activity of chapter.activities) {
      const section = group(block.section, 'activity', activity.title);
      const rows = activity.files.map(file => fileRow(section.section, file));
      bindGroup(section.input, rows);
      children.push(...rows);
    }
    bindGroup(block.input, children);
  }

  if (!items.length) warnings.push('未找到可下载的课件。');
  if (missing) warnings.push('有 ' + missing + ' 个活动读取失败。');
  $('#notice').textContent = warnings.join(' ');
  $('#notice').hidden = !warnings.length;
  $('#reload').hidden = !warnings.length;
  if (items.length) {
    bindGroup($('#all'), items);
    selectionChanged();
    $('#toolbar').hidden = false;
  }
}

function showTask(active) {
  $('#selection').hidden = active;
  $('#task').hidden = !active;
  $('#hint').hidden = !active;
  $('#reload').hidden = active || $('#notice').hidden;
  for (const { input } of groups) {
    input.disabled = active;
    if (input !== $('#all')) input.closest('section').hidden = active && !input.checked && !input.indeterminate;
  }
  for (const item of items) {
    item.input.disabled = active;
    item.row.hidden = active && !item.input.checked;
    item.result.hidden = !active;
    if (!active) {
      delete item.blob;
      item.retry.hidden = true;
    }
  }
}

const labels = {
  queued: '等待中', active: '下载中', ready: '待打包',
  done: '已保存', failed: '下载失败', canceled: '已取消'
};

function update(message) {
  let saved = 0, ready = 0, failed = 0, canceled = 0;
  for (const { state, result, retry } of selected) {
    if (result.dataset.state !== state) {
      result.textContent = labels[state];
      result.dataset.state = state;
      retry.hidden = state !== 'failed';
    }
    if (state === 'failed') retry.disabled = !!controller;
    if (state === 'done') saved++;
    if (state === 'ready') ready++;
    if (state === 'failed') failed++;
    if (state === 'canceled') canceled++;
  }
  const counts = ['已保存 ' + saved + ' / ' + selected.length];
  if (ready) counts.push('待打包 ' + ready);
  if (failed) counts.push('失败 ' + failed);
  if (canceled) counts.push('已取消 ' + canceled);
  $('#summary').textContent = counts.join('  ·  ');
  $('#progress').max = selected.length;
  $('#progress').value = saved + ready + failed + canceled;
  $('#cancel').hidden = !controller;
  $('#cancel').disabled = !!controller?.signal.aborted;
  $('#reset').hidden = !!controller;
  $('#save').hidden = !!controller || !ready;
  $('#save').textContent = failed ? '仅打包成功项' : '保存 ZIP';
  let hint = message || '';
  if (controller) hint = saving ? '正在打包并保存 ZIP…' : '下载期间请保留此标签页。';
  else if (!hint && ready && failed) hint = '可重试失败项后一起打包，或先保存成功项。';
  else if (!hint && failed && !zip && $('#mode').value === 'zip') hint = '重试成功的文件将单独保存。';
  $('#hint').textContent = hint;
  $('#hint').hidden = !hint;
}

async function run(partial = false) {
  if (controller) return;
  controller = new AbortController();
  const signal = controller.signal;
  let error;
  try {
    update();
    await downloadBatch(course, selected, zip, signal, update);
    if (zip && !signal.aborted && (partial || selected.every(item => item.state === 'ready'))) {
      saving = true;
      update();
      await saveArchive(course, selected, signal);
      if (partial) zip = false;
    }
  } catch (e) {
    error = e instanceof RangeError ? e.message : 'ZIP 保存失败，可重新保存。';
  } finally {
    if (signal.aborted) {
      zip = false;
      for (const item of selected) {
        if (['queued', 'active', 'ready'].includes(item.state)) item.state = 'canceled';
        delete item.blob;
      }
      error = '任务已取消，已保存的文件不受影响。';
    }
    controller = null;
    saving = false;
    update(error);
  }
}

$('#start').onclick = () => {
  const used = new Set();
  for (const item of selected) {
    item.filename = uniqueFilename(item.file.name, used);
    item.state = 'queued';
  }
  zip = $('#mode').value === 'zip';
  showTask(true);
  run();
};
$('#cancel').onclick = () => {
  controller.abort();
  update();
};
$('#save').onclick = () => run(true);
$('#reset').onclick = () => showTask(false);
$('#reload').onclick = () => location.reload();
window.addEventListener('beforeunload', event => {
  if (controller || selected.some(item => item.blob)) event.preventDefault();
});

init().catch(() => {
  $('#notice').textContent = '无法读取课程，请确认已登录并从课程页面打开。';
  $('#reload').hidden = false;
});
