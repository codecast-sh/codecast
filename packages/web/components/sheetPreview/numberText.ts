/** Text a spreadsheet draws as a number or a time, against the right edge of its cell. */
export const isNumberText = (text: string) => /^[-+(]?[$€£¥₹]?\d[\d,.]*(?:[eE][-+]?\d+)?%?\)?$/.test(text) || /^\d{1,2}:\d{2}/.test(text);
