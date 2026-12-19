/**
 * How big an image may be on its way to the model. The page prepares each one
 * (turned the right way up, scaled, location data dropped) before it is sent;
 * the server checks the same limits, since anything can post to it.
 */

/** The most one image may be once prepared, in bytes. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * The longest side, in pixels, the page scales a photo down to. Vision models
 * read no more detail than this (they scale larger images down themselves),
 * and a phone's 12-48 megapixel photo comes out well under MAX_IMAGE_BYTES.
 */
export const IMAGE_MAX_EDGE = 2048;

/** What an image is when the server or the page says why it cannot go. */
export const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
