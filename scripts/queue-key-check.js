/** true se o conteúdo do .env tem JUMA_QUEUE_API_KEY com valor (linha comentada ou vazia não conta). */
function hasQueueKey(content) {
  return String(content || '')
    .split(/\r?\n/)
    .some((line) => /^\s*JUMA_QUEUE_API_KEY\s*=\s*['"]?[^\s'"#]+/.test(line));
}

module.exports = { hasQueueKey };
