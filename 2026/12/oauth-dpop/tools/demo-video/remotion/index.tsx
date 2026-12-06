import React from 'react';
import {AbsoluteFill, Composition, Easing, interpolate, OffthreadVideo, registerRoot, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';

interface Box {x: number; y: number; width: number; height: number}
interface Timeline {
  fps: number;
  viewport: {width: number; height: number};
  seconds: number;
  scenes: {at: number; title: string; detail: string; focus?: Box}[];
  clicks: {at: number; box: Box}[];
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const ease = Easing.out(Easing.cubic);
const captionHeight = 108;

function ConfidentialDemo({scenes, clicks, viewport: {width, height}}: Timeline) {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const ms = frame * 1000 / fps;
  const index = Math.max(0, scenes.findLastIndex((scene) => scene.at <= ms));
  const scene = scenes[index];
  const focus = scene.focus;
  const zoom = focus ? Math.min(1.19, (width - 56) / focus.width, (height - 48) / focus.height) : 1;
  const scale = interpolate(ms - scene.at, [0, 430], [1, Math.max(1, zoom)], {
    easing: ease, extrapolateLeft: 'clamp', extrapolateRight: 'clamp',
  });
  const x = focus ? clamp(width / 2 - (focus.x + focus.width / 2) * scale, width * (1 - scale), 0) : 0;
  const y = focus ? clamp(height / 2 - (focus.y + focus.height / 2) * scale, height * (1 - scale), 0) : 0;
  const click = clicks.find(({at}) => ms >= at - 230 && ms <= at + 580);
  const elapsed = click ? ms - click.at : 0;
  const travel = interpolate(elapsed, [-230, 0], [1, 0], {easing: ease, extrapolateRight: 'clamp'});
  const fade = interpolate(elapsed, [0, 280, 580], [1, 1, 0], {extrapolateLeft: 'clamp'});
  const cx = click ? click.box.x + click.box.width / 2 : 0;
  const cy = click ? click.box.y + click.box.height / 2 : 0;
  return (
    <AbsoluteFill style={{background: '#102233', color: '#f4f8fb', fontFamily: '"Hiragino Sans", "Noto Sans CJK JP", sans-serif'}}>
      <div style={{position: 'relative', width, height, overflow: 'hidden'}}>
        <AbsoluteFill style={{transformOrigin: 'top left', transform: `translate(${x}px, ${y}px) scale(${scale})`}}>
          <OffthreadVideo src={staticFile('browser.webm')} muted style={{width, height}} />
          {click && (
            <>
              <div style={{position: 'absolute', left: click.box.x - 4, top: click.box.y - 4,
                width: click.box.width + 8, height: click.box.height + 8, boxSizing: 'border-box',
                border: '3px solid #0d8073', borderRadius: 8, opacity: fade, boxShadow: '0 0 0 2px white'}} />
              {elapsed >= 0 && (
                <div style={{position: 'absolute', left: cx - 16, top: cy - 16, width: 32, height: 32,
                  boxSizing: 'border-box', border: '3px solid #0d8073', borderRadius: '50%', opacity: fade,
                  transform: `scale(${1 + elapsed / 420})`}} />
              )}
              <svg viewBox="0 0 28 34" width={28} height={34} style={{position: 'absolute',
                left: cx + 40 * travel, top: cy + 28 * travel, opacity: fade}}>
                <path d="M2 2 25 19 15 20 11 31Z" fill="#102233" stroke="white" strokeWidth="2.5" strokeLinejoin="round" />
              </svg>
            </>
          )}
        </AbsoluteFill>
      </div>
      <div style={{display: 'flex', alignItems: 'center', gap: 24, height: captionHeight,
        boxSizing: 'border-box', padding: '0 32px', borderTop: '2px solid #68d4c3'}}>
        <div style={{color: '#91dfd1', fontSize: 20, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap'}}>
          {index + 1} / {scenes.length}
        </div>
        <div style={{display: 'grid', gap: 7}}>
          <strong style={{fontSize: 30, lineHeight: 1.2}}>{scene.title}</strong>
          <div style={{fontSize: 21, lineHeight: 1.35, color: '#dce7ed'}}>{scene.detail}</div>
        </div>
      </div>
    </AbsoluteFill>
  );
}

const placeholders: Timeline = {
  fps: 30, viewport: {width: 1280, height: 800}, seconds: 1, clicks: [],
  scenes: [{at: 0, title: 'Confidential Client + DPoP', detail: 'pnpm record'}],
};

registerRoot(() => (
  <Composition id="ConfidentialDemo" component={ConfidentialDemo} fps={30} width={1280} height={908}
    durationInFrames={30} defaultProps={placeholders} calculateMetadata={({props}) => ({
      fps: props.fps,
      width: props.viewport.width,
      height: props.viewport.height + captionHeight,
      durationInFrames: Math.floor(props.seconds * props.fps),
    })} />
));
