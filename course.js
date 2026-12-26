function courseLocation(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return;
  }
  const match = url.pathname.match(/^\/course\/(\d+)(?:\/|$)/);
  if (match && /^https?:$/.test(url.protocol)) {
    return { origin: url.origin, course: match[1] };
  }
}

async function readList(url, keys) {
  const response = await fetch(url, {
    credentials: 'include', cache: 'no-store',
    headers: { 'X-Requested-With': 'XMLHttpRequest' }
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const payload = await response.json();
  const data = payload?.data ?? payload;
  if (Array.isArray(data)) return data;
  for (const key of keys) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  throw new Error('无法识别课程数据');
}

function normalizeFiles(activity, rows, references) {
  const files = new Map();
  for (const row of rows) {
    if (!row || row.allow_download === false || row.upload?.allow_download === false) continue;
    // 课程 uploads 的 id 是文件 ID，活动 upload_references 的 id 是引用 ID。
    const uploadId = row.upload_id || row.upload?.id || (!references && row.id);
    const id = row.reference_id || row.upload_reference_id || (references && row.id);
    const validUpload = /^\d+$/.test(uploadId);
    const validReference = /^\d+$/.test(id);
    if (!validUpload && !validReference) continue;
    const key = validUpload ? 'u' + uploadId : 'r' + id;
    if (!files.has(key)) {
      files.set(key, {
        id: validReference ? id : undefined,
        uploadId: validUpload ? uploadId : undefined,
        activityId: activity.id,
        name: String(row.name || row.reference_name || row.upload?.name || row.title || '课件 ' + (uploadId || id)),
        size: Number(row.size || row.upload?.size) || 0
      });
    }
  }
  return [...files.values()];
}

async function loadCourse({ origin, course }) {
  const base = origin + '/api/courses/' + course;
  const [activities, modules] = await Promise.all([
    readList(base + '/activities?sub_course_id=0', ['activities']),
    readList(base + '/modules', ['modules']).catch(() => [])
  ]);
  const chapters = new Map();
  for (const module of modules) {
    chapters.set(String(module.id), { title: module.title || module.name || '章节 ' + module.id, activities: [] });
  }

  let missing = 0;
  for (const activity of activities) {
    if (!/^\d+$/.test(activity?.id) || activity.allow_download === false) continue;
    if (activity.type && activity.type !== 'courseware') continue;
    let rows = activity.uploads;
    const references = !Array.isArray(rows);
    if (references) {
      if (activity.type !== 'courseware') continue;
      try {
        rows = await readList(origin + '/api/activities/' + activity.id + '/upload_references',
          ['references', 'referances', 'value']);
      } catch {
        missing++;
        continue;
      }
    }
    const files = normalizeFiles(activity, rows, references);
    if (!files.length) continue;
    const key = String(activity.module_id ?? activity.module?.id ?? '');
    if (!chapters.has(key)) {
      const title = activity.module?.title || (key ? '章节 ' + key : '未分章节');
      chapters.set(key, { title, activities: [] });
    }
    chapters.get(key).activities.push({ title: activity.title || activity.name || '活动 ' + activity.id, files });
  }
  return { chapters: [...chapters.values()].filter(chapter => chapter.activities.length), missing };
}

function uniqueFilename(name, used) {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/^\.+|[. ]+$/g, '') || '课件';
  const safe = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(cleaned) ? '_' + cleaned : cleaned;
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  let filename = safe;
  for (let i = 1; used.has(filename.toLowerCase()); i++) {
    filename = base + ' (' + i + ')' + ext;
  }
  used.add(filename.toLowerCase());
  return filename;
}

function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '未知大小';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  return size.toFixed(unitIndex === 0 ? 0 : 2) + ' ' + units[unitIndex];
}
