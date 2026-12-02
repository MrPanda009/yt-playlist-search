const hero = document.querySelector('.landing-hero');
const field = hero.querySelector('.video-field');
const toggle = hero.querySelector('.motion-toggle');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const route = ['tape', 'night', 'mountain', 'ramen', 'keyboard', 'wave', 'desert', 'city', 'planet']
  .map(name => field.querySelector(`.tile-${name}`));
const match = route.at(-1);

let activeTile;
let timer;
let step = 0;
let paused = false;
let inView = false;

function positionCursor(tile) {
  const bounds = field.getBoundingClientRect();
  const thumbnail = tile.querySelector('.video-thumbnail').getBoundingClientRect();
  const x = thumbnail.left - bounds.left + thumbnail.width * 0.58;
  const y = thumbnail.top - bounds.top + thumbnail.height * 0.45;
  field.style.setProperty('--cursor-x', `${x}px`);
  field.style.setProperty('--cursor-y', `${y}px`);
}

function clearSelection() {
  activeTile?.classList.remove('is-inspected', 'is-match');
  field.classList.remove('has-match');
}

function visitTile() {
  clearSelection();
  const visibleTiles = route.filter(tile => tile.offsetWidth > 0);
  activeTile = visibleTiles[step] ?? match;
  positionCursor(activeTile);
  field.classList.add('has-cursor');

  timer = window.setTimeout(() => {
    const found = activeTile === match;
    activeTile.classList.add(found ? 'is-match' : 'is-inspected');
    field.classList.toggle('has-match', found);
    step += 1;

    if (found) {
      timer = window.setTimeout(() => {
        clearSelection();
        field.classList.remove('has-cursor');
        step = 0;
        timer = window.setTimeout(visitTile, 500);
      }, 2050);
    } else {
      timer = window.setTimeout(visitTile, 290);
    }
  }, 445);
}

function updateMotion() {
  const reduce = reducedMotion.matches;
  const canPlay = !reduce && !paused && inView && !document.hidden;

  toggle.hidden = reduce;
  toggle.setAttribute('aria-label', paused ? 'Play animation' : 'Pause animation');
  hero.classList.toggle('has-motion', !reduce);
  hero.classList.toggle('is-paused', !canPlay);
  window.clearTimeout(timer);

  clearSelection();
  field.classList.remove('has-cursor');
  step = 0;

  if (canPlay) {
    timer = window.setTimeout(visitTile, 150);
  }
}

toggle.addEventListener('click', () => {
  paused = !paused;
  updateMotion();
});

reducedMotion.addEventListener('change', updateMotion);
document.addEventListener('visibilitychange', updateMotion);
window.addEventListener('resize', () => {
  if (activeTile?.offsetWidth) positionCursor(activeTile);
});

const observer = new IntersectionObserver(([entry]) => {
  inView = entry.isIntersecting;
  updateMotion();
}, { threshold: 0.25 });
observer.observe(hero);
