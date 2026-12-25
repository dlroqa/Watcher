// Render directional controls visibly when people review potentially untrusted text.
// This is a display transformation; callers retain the original data.
export function showDirectionalControls(text){
  return text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/g,character=>`⟦U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')}⟧`);
}

export function containsDirectionalControls(text){
  return /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/.test(text);
}
