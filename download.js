// 先尝试原件。单文件下载只需重定向后的地址，批量下载直接消费响应体。
async function fetchDocument(url, signal) {
  const response = await fetch(url, { credentials: 'include', signal });
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok || /text\/html|application\/json/i.test(contentType)) {
    await response.body?.cancel();
    throw new Error(response.ok ? '请检查登录状态' : 'HTTP ' + response.status);
  }
  return response;
}

async function resolveDocument(baseUrl, { id, uploadId, activityId }, signal) {
  if (/^\d+$/.test(String(uploadId)) && /^\d+$/.test(String(activityId))) {
    const url = new URL('/api/uploads/' + uploadId + '/blob', baseUrl);
    url.searchParams.set('preview', 'true');
    url.searchParams.set('refer_type', 'learning_activity');
    url.searchParams.set('refer_id', activityId);
    try {
      const response = await fetchDocument(url.href, signal);
      return { url: response.url || url.href, response };
    } catch (error) {
      if (signal?.aborted || !id) throw error;
    }
  }
  if (!id) throw new Error('缺少文件引用');
  const apiUrl = baseUrl + '/api/uploads/reference/document/' + encodeURIComponent(id) + '/url?preview=true';
  const response = await fetch(apiUrl, { credentials: 'include', signal });
  if (!response.ok) throw new Error('无法获取下载链接（HTTP ' + response.status + '）');
  const data = await response.json();
  let previewUrl;
  try {
    previewUrl = typeof data.url === 'string' && data.url ? new URL(data.url, baseUrl) : null;
  } catch {
    previewUrl = null;
  }
  if (data.status !== 'ready' || !previewUrl || !/^https?:$/.test(previewUrl.protocol)) {
    throw new Error('无法获取下载链接');
  }
  return { url: previewUrl.href };
}
