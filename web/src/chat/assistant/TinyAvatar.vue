<script setup lang="ts">
/**
 * Tiny, the assistant: the TinySuite bunny in TinyWebUI's slate, eyes only
 * (brand/characters/tiny.svg in tinysuite-site). Like the mascot in the demo
 * videos, the eyes slide and blink and the body may hop, bob and squash over
 * a soft shadow; nothing else is added. `mood` picks what it acts out; `still`
 * draws it at rest (the sidebar), and reduced motion stills it everywhere.
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import type { TinyMood } from '../../model/tiny_mood.ts';

const props = withDefaults(defineProps<{ mood?: TinyMood, still?: boolean }>(), { mood: 'idle', still: false });

// Where the eyes look, -1..1 (+x right, +y down). Set from here, eased by CSS.
const gx = ref(0.25);
const gy = ref(0);
let timer: ReturnType<typeof setTimeout> | null = null;
let beat = 0;
const rand = (a: number, b: number) => a + Math.random() * (b - a);

/** One glance for the mood, and how long to hold it (ms). */
function glance(mood: TinyMood): [number, number, number] {
  beat += 1;
  switch (mood) {
    // Reading: along a line in small steps, then back to the start of the next.
    case 'browsing': { const step = beat % 6; return [step === 5 ? -0.9 : -0.9 + step * 0.4, 0.35 + (Math.floor(beat / 6) % 3) * 0.15, step === 5 ? 380 : 260]; }
    case 'thinking': return [beat % 2 ? -0.7 : 0.7, -0.8, rand(900, 1500)];
    case 'writing': return [rand(-0.3, 0.3), 0.75, rand(300, 600)];
    case 'working': return [rand(-0.5, 0.5), rand(-0.1, 0.3), rand(400, 800)];
    case 'waiting': return [0.6, 0.45, 2000];
    case 'happy': return [0.2, -0.3, 900];
    default: {
      // Idle: hold a glance, then dart to the next one, as eyes do; mostly near the middle.
      const far = Math.random() < 0.3;
      return [far ? rand(-1, 1) : rand(-0.3, 0.5), far ? rand(-0.6, 0.6) : rand(-0.2, 0.2), rand(1400, 4200)];
    }
  }
}

function look() {
  const [x, y, hold] = glance(props.mood);
  gx.value = x; gy.value = y;
  timer = setTimeout(look, hold);
}
function stop() { if (timer) clearTimeout(timer); timer = null; }

const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
watch(() => [props.mood, props.still] as const, ([, still]) => {
  stop();
  beat = 0;
  if (still || reduced) { gx.value = 0.25; gy.value = 0; return; }
  look();
}, { immediate: true });
onBeforeUnmount(stop);
</script>

<template>
  <svg class="tiny" :class="[`tiny-${mood}`, { 'tiny-still': still }]" viewBox="9 -14 282 312" aria-hidden="true">
    <ellipse class="tiny-shadow" cx="150" cy="289" rx="78" ry="7" />
    <g class="tiny-body">
      <path class="tiny-fill" d="M 119.61 41.88 L 119.38 40.83 L 119.10 39.79 L 118.77 38.76 L 118.39 37.75 L 117.96 36.76 L 117.49 35.79 L 116.96 34.84 L 116.39 33.93 L 115.78 33.04 L 115.12 32.18 L 114.42 31.36 L 113.68 30.57 L 112.91 29.82 L 112.10 29.11 L 111.25 28.44 L 110.37 27.81 L 109.46 27.22 L 108.53 26.68 L 107.57 26.19 L 106.58 25.74 L 105.58 25.35 L 104.56 25.00 L 103.52 24.70 L 102.47 24.46 L 101.41 24.27 L 100.34 24.12 L 99.26 24.04 L 98.18 24.00 L 97.10 24.02 L 96.02 24.09 L 94.95 24.21 L 93.88 24.39 L 92.83 24.62 L 91.79 24.90 L 90.76 25.23 L 89.75 25.61 L 88.76 26.04 L 87.79 26.51 L 86.84 27.04 L 85.93 27.61 L 85.04 28.22 L 84.18 28.88 L 83.36 29.58 L 82.57 30.32 L 81.82 31.09 L 81.11 31.90 L 80.44 32.75 L 79.81 33.63 L 79.22 34.54 L 78.68 35.47 L 78.19 36.43 L 77.74 37.42 L 77.35 38.42 L 77.00 39.44 L 76.70 40.48 L 76.46 41.53 L 76.27 42.59 L 76.12 43.66 L 76.04 44.74 L 76.00 45.82 L 76.02 46.90 L 76.09 47.98 L 76.21 49.05 L 85.40 114.68 L 85.24 114.74 L 82.03 116.12 L 78.92 117.65 L 75.93 119.36 L 73.11 121.26 L 70.49 123.36 L 68.09 125.66 L 65.94 128.13 L 64.04 130.75 L 62.37 133.50 L 60.92 136.34 L 59.66 139.24 L 58.54 142.17 L 57.52 145.10 L 56.55 148.00 L 55.59 150.87 L 54.60 153.70 L 53.55 156.49 L 52.41 159.25 L 51.19 161.98 L 49.89 164.72 L 48.53 167.47 L 47.15 170.24 L 45.80 173.07 L 44.52 175.95 L 43.38 178.89 L 42.42 181.88 L 41.70 184.92 L 41.26 188.00 L 41.12 191.09 L 41.29 194.18 L 41.78 197.25 L 42.57 200.28 L 43.63 203.24 L 44.92 206.14 L 46.39 208.97 L 47.99 211.72 L 49.65 214.42 L 51.34 217.07 L 53.00 219.69 L 54.60 222.30 L 56.13 224.92 L 57.57 227.56 L 58.93 230.25 L 60.24 232.98 L 61.52 235.75 L 62.81 238.56 L 64.15 241.39 L 65.60 244.21 L 67.18 246.99 L 68.95 249.69 L 70.92 252.29 L 73.11 254.74 L 75.53 257.01 L 78.17 259.09 L 81.01 260.96 L 84.04 262.61 L 87.20 264.06 L 90.48 265.31 L 93.82 266.41 L 97.19 267.38 L 100.57 268.27 L 103.92 269.11 L 107.22 269.94 L 110.48 270.80 L 113.70 271.71 L 116.87 272.70 L 120.03 273.76 L 123.17 274.89 L 126.34 276.07 L 129.54 277.27 L 132.80 278.44 L 136.11 279.55 L 139.50 280.54 L 142.95 281.37 L 146.45 281.99 L 150.00 282.38 L 153.56 282.50 L 157.13 282.35 L 160.66 281.93 L 164.14 281.24 L 167.56 280.32 L 170.90 279.20 L 174.16 277.92 L 177.33 276.54 L 180.44 275.10 L 183.49 273.63 L 186.51 272.19 L 189.52 270.80 L 192.53 269.47 L 195.58 268.22 L 198.68 267.04 L 201.82 265.90 L 205.02 264.79 L 208.26 263.68 L 211.52 262.51 L 214.76 261.26 L 217.97 259.88 L 221.08 258.35 L 224.07 256.64 L 226.89 254.74 L 229.51 252.64 L 231.91 250.34 L 234.06 247.87 L 235.96 245.25 L 237.63 242.50 L 239.08 239.66 L 240.34 236.76 L 241.46 233.83 L 242.48 230.90 L 243.45 228.00 L 244.41 225.13 L 245.40 222.30 L 246.45 219.51 L 247.59 216.75 L 248.81 214.02 L 250.11 211.28 L 251.47 208.53 L 252.85 205.76 L 254.20 202.93 L 255.48 200.05 L 256.62 197.11 L 257.58 194.12 L 258.30 191.08 L 258.74 188.00 L 258.88 184.91 L 258.71 181.82 L 258.22 178.75 L 257.43 175.72 L 256.37 172.76 L 255.08 169.86 L 253.61 167.03 L 252.01 164.28 L 250.35 161.58 L 248.66 158.93 L 247.00 156.31 L 245.40 153.70 L 243.87 151.08 L 242.43 148.44 L 241.07 145.75 L 239.76 143.02 L 238.48 140.25 L 237.19 137.44 L 235.85 134.61 L 234.40 131.79 L 232.82 129.01 L 231.05 126.31 L 229.08 123.71 L 226.89 121.26 L 224.47 118.99 L 221.83 116.91 L 218.99 115.04 L 215.96 113.39 L 214.85 112.88 L 223.79 49.05 L 223.91 47.98 L 223.98 46.90 L 224.00 45.82 L 223.96 44.74 L 223.88 43.66 L 223.73 42.59 L 223.54 41.53 L 223.30 40.48 L 223.00 39.44 L 222.65 38.42 L 222.26 37.42 L 221.81 36.43 L 221.32 35.47 L 220.78 34.54 L 220.19 33.63 L 219.56 32.75 L 218.89 31.90 L 218.18 31.09 L 217.43 30.32 L 216.64 29.58 L 215.82 28.88 L 214.96 28.22 L 214.07 27.61 L 213.16 27.04 L 212.21 26.51 L 211.24 26.04 L 210.25 25.61 L 209.24 25.23 L 208.21 24.90 L 207.17 24.62 L 206.12 24.39 L 205.05 24.21 L 203.98 24.09 L 202.90 24.02 L 201.82 24.00 L 200.74 24.04 L 199.66 24.12 L 198.59 24.27 L 197.53 24.46 L 196.48 24.70 L 195.44 25.00 L 194.42 25.35 L 193.42 25.74 L 192.43 26.19 L 191.47 26.68 L 190.54 27.22 L 189.63 27.81 L 188.75 28.44 L 187.90 29.11 L 187.09 29.82 L 186.32 30.57 L 185.58 31.36 L 184.88 32.18 L 184.22 33.04 L 183.61 33.93 L 183.04 34.84 L 182.51 35.79 L 182.04 36.76 L 181.61 37.75 L 181.23 38.76 L 180.90 39.79 L 180.62 40.83 L 180.39 41.88 L 180.21 42.95 L 172.31 99.42 L 170.46 98.73 L 167.20 97.56 L 163.89 96.45 L 160.50 95.46 L 157.05 94.63 L 153.55 94.01 L 150.00 93.62 L 146.44 93.50 L 142.87 93.65 L 139.34 94.07 L 135.86 94.76 L 132.44 95.68 L 129.10 96.80 L 127.42 97.46 L 119.79 42.95 L 119.61 41.88 Z" />
      <g class="tiny-eyes" :style="{ '--gx': gx, '--gy': gy }">
        <g class="tiny-lids">
          <ellipse cx="136.93" cy="181.69" rx="11.11" ry="13.96" />
          <ellipse cx="167.42" cy="181.69" rx="11.11" ry="13.96" />
        </g>
      </g>
    </g>
  </svg>
</template>
