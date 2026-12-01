export const $ = selector => document.querySelector(selector);
$('#upload-form-slot').append($('#upload-form-template').content.cloneNode(true));
export const isVideoFile = file => /\.(mp4|mov|webm|mkv)$/i.test(file.name);
const isAudioFile = file => /\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(file.name);
export const isMediaFile = file => isVideoFile(file) || isAudioFile(file);
export const isImageFile = file => /\.(png|jpe?g|webp)$/i.test(file.name);
export function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}
export function icon(name) {
  return lucide.createElement(lucide.icons[name], { width: 18, height: 18, 'aria-hidden': 'true' });
}
export function knowledgeTitle(content) {
  return content.trim().split(/\r?\n/).find(line => line.trim())?.trim().replace(/\s+/g, ' ').slice(0, 80) || 'Pasted knowledge';
}
