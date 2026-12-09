// Background Service Worker
const LOG_PREFIX = '[TronClass++]';

console.log(`${LOG_PREFIX} Service worker started`);

// 监听来自content script的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  console.log(`${LOG_PREFIX} Message received:`, request.type);

  if (request.type === 'DOWNLOAD_FILE') {
    console.log(`${LOG_PREFIX} Download request:`, request.fileName);
    downloadFile(request.fileId, request.fileName, request.baseUrl, request.uploadId, request.activityId)
      .then(() => {
        console.log(`${LOG_PREFIX} Download success`);
        sendResponse({ success: true });
      })
      .catch(error => {
        console.error(`${LOG_PREFIX} Download error:`, error);
        sendResponse({ success: false, error: error.message });
      });
    return true; // 保持消息通道开启以进行异步响应
  }

  if (request.type === 'UPDATE_BADGE') {
    console.log(`${LOG_PREFIX} Update badge:`, request.count);
    updateBadge(request.count, sender.tab?.id);
    sendResponse({ success: true });
    return true;
  }
});

// 下载文件函数
async function downloadFile(fileId, fileName, baseUrl, uploadId, activityId) {
  console.log(`${LOG_PREFIX} Starting download:`, fileName, 'ID:', fileId);
  
  if (!baseUrl) {
    throw new Error('未提供基础域名 (Base URL)');
  }

  try {
    let downloadUrl;
    if (/^\d+$/.test(String(uploadId)) && /^\d+$/.test(String(activityId))) {
      const originalUrl = new URL(`/api/uploads/${uploadId}/blob`, baseUrl);
      originalUrl.searchParams.set('preview', 'true');
      originalUrl.searchParams.set('refer_type', 'learning_activity');
      originalUrl.searchParams.set('refer_id', activityId);
      try {
        // 先解析原件重定向，不把整个文件读入内存。
        const response = await fetch(originalUrl.href, { credentials: 'include' });
        const contentType = response.headers.get('content-type') || '';
        await response.body?.cancel();
        if (!response.ok || /text\/html|application\/json/i.test(contentType)) {
          throw new Error('无法获取原文件');
        }
        downloadUrl = response.url || originalUrl.href;
      } catch {
        // 原件获取失败时，继续使用原有文档预览链路。
      }
    }
    if (!downloadUrl) {
      const apiUrl = `${baseUrl}/api/uploads/reference/document/${fileId}/url?preview=true`;
      const response = await fetch(apiUrl, { credentials: 'include' });
      if (!response.ok) {
        throw new Error(`无法获取下载链接（HTTP ${response.status}）`);
      }
      const data = await response.json();
      if (data.status !== 'ready' || !data.url) {
        throw new Error('无法获取下载链接');
      }
      downloadUrl = data.url;
    }

    await new Promise((resolve, reject) => {
      chrome.downloads.download({
        url: downloadUrl,
        filename: fileName,
        saveAs: true
      }, (downloadId) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else if (downloadId == null) reject(new Error('无法启动下载'));
        else resolve(downloadId);
      });
    });

    console.log(`${LOG_PREFIX} Download initiated`);
  } catch (error) {
    console.error(`${LOG_PREFIX} Download failed:`, error);
    throw error;
  }
}

// 更新浏览器扩展图标角标
function updateBadge(count, tabId) {
  const text = count > 0 ? String(count) : '';
  
  if (tabId) {
    // 为特定标签页设置角标
    chrome.action.setBadgeText({ text: text, tabId: tabId });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ color: '#4caf50', tabId: tabId });
    }
  } else {
    // 全局设置
    chrome.action.setBadgeText({ text: text });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ color: '#4caf50' });
    }
  }
  
  console.log(`${LOG_PREFIX} Badge updated:`, text);
}

console.log(`${LOG_PREFIX} Ready to handle download requests`);

