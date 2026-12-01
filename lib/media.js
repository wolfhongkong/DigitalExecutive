import { extname } from 'node:path';

export const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.mkv'];
export const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac'];

const extension = filename => extname(filename || '').toLowerCase();
export const isVideoFile = filename => VIDEO_EXTENSIONS.includes(extension(filename));
export const isAudioFile = filename => AUDIO_EXTENSIONS.includes(extension(filename));
export const isMediaFile = filename => isVideoFile(filename) || isAudioFile(filename);
