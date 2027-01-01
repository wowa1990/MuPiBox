// Rubber band at the ends of a list that scrolls natively (Swiper's css-mode: there is no "resistance" there and a Chromium
// kiosk has no overscroll of its own). Pulled past the first or the last album, the whole row follows the finger a little - the
// further, the heavier it gets - and on letting go it springs back to its place, over the mark and back a few times, like a weight on a spring.

/** The farthest the row can be drawn away from its end, in px (it is never quite reached: the pull gets heavier and heavier). */
export const BOUNCE_MAX = 110
// (the first pixels follow the finger at about one half, every next pixel gives less: the way is BOUNCE_MAX * (1 - e^(-pull / REACH)))
const REACH = 170
/** How long the spring back lasts, in ms. */
export const SPRING_MS = 900
// (a weight on a spring: one swing takes SWING_MS, DAMPING 0.3 = it goes about 37 % of the way over the mark, then 13 % the other way ...)
const SWING_MS = 520
const DAMPING = 0.3

/** How far (px) the row is drawn for a finger that has pulled `pull` px past the end. */
export function rubberBand(pull: number): number {
  if (!(pull > 0)) return 0
  return BOUNCE_MAX * (1 - Math.exp(-pull / REACH))
}

/** Where the row is `ms` after letting go at `from` px: swinging over the mark (0) and back, less each time. */
export function springOffset(from: number, ms: number): number {
  if (ms <= 0) return from
  if (ms >= SPRING_MS) return 0
  const w = (2 * Math.PI) / SWING_MS
  const wd = w * Math.sqrt(1 - DAMPING * DAMPING)
  const t = ms
  return from * Math.exp(-DAMPING * w * t) * (Math.cos(wd * t) + ((DAMPING * w) / wd) * Math.sin(wd * t))
}

/** The same as the steps of an animation: one value about every 16 ms, the last one is 0. */
export function springSteps(from: number): number[] {
  const steps: number[] = []
  for (let ms = 0; ms < SPRING_MS; ms += 16) steps.push(Math.round(springOffset(from, ms) * 10) / 10)
  steps.push(0)
  return steps
}

/**
 * The state of one touch: fed with the position of the finger and of the scroll, it says where the row is to be drawn.
 * +n = to the right (pulled past the start), -n = to the left (pulled past the end), 0 = in its place.
 */
export class EdgeBounceGesture {
  private startX = 0
  private startY = 0
  private lastX = 0
  private side: 0 | 1 | -1 = 0 // 1: the start is pulled, -1: the end
  private anchor = 0 // where the finger was when the row was pulled past its end

  public begin(x: number, y: number): void {
    this.startX = this.lastX = this.anchor = x
    this.startY = y
    this.side = 0
  }

  /** `left` = scrollLeft of the row, `max` = its greatest scrollLeft (scrollWidth - clientWidth). */
  public move(x: number, y: number, left: number, max: number): number {
    const atStart = left <= 1
    const atEnd = left >= max - 1
    if (this.side === 0) {
      // (only a finger that moves more sideways than up or down, and only once the row is at its end and the finger goes on outwards)
      const sideways = Math.abs(x - this.startX) > Math.abs(y - this.startY)
      if (sideways && atStart && x > this.lastX) {
        this.side = 1
        this.anchor = this.lastX
      } else if (sideways && atEnd && x < this.lastX) {
        this.side = -1
        this.anchor = this.lastX
      }
    }
    this.lastX = x
    if (this.side === 0) return 0
    const pull = this.side === 1 ? x - this.anchor : this.anchor - x
    if (pull <= 0) {
      // (the finger is back where it started to pull: the row scrolls again as usual)
      this.side = 0
      return 0
    }
    return this.side * rubberBand(pull)
  }
}

/**
 * Puts the rubber band on a `swiper-container` in css-mode. The returned function takes it off again.
 * The row is moved with the `translate` property, which Swiper itself never sets.
 */
export function attachEdgeBounce(container: HTMLElement): () => void {
  const wrapper = (): HTMLElement | null => (container as unknown as { swiper?: { wrapperEl?: HTMLElement } }).swiper?.wrapperEl ?? null
  const gesture = new EdgeBounceGesture()
  let shown = 0
  let swing: Animation | null = null

  const stopSwing = (): void => {
    swing?.cancel()
    swing = null
  }
  const draw = (offset: number): void => {
    const el = wrapper()
    if (!el) return
    shown = offset
    el.style.translate = offset === 0 ? '' : `${offset}px 0`
  }
  const onStart = (event: TouchEvent): void => {
    const t = event.touches[0]
    if (!t || event.touches.length > 1) return
    // (touched while it is still swinging: it stops where it is and the finger takes it)
    if (swing) {
      const now = Number.parseFloat(getComputedStyle(wrapper() ?? container).translate) || 0
      stopSwing()
      draw(now)
    }
    gesture.begin(t.clientX, t.clientY)
  }
  const onMove = (event: TouchEvent): void => {
    const t = event.touches[0]
    const el = wrapper()
    if (!t || !el || event.touches.length > 1) return
    const offset = gesture.move(t.clientX, t.clientY, el.scrollLeft, el.scrollWidth - el.clientWidth)
    if (offset !== shown) draw(offset)
  }
  const onEnd = (): void => {
    const el = wrapper()
    if (!el || shown === 0) return
    const from = shown
    draw(0)
    if (typeof el.animate !== 'function') return
    // (the swing is an animation of its own: the row is in its place all the time as far as the styles go)
    stopSwing()
    swing = el.animate(
      springSteps(from).map((x) => ({ translate: `${x}px 0` })),
      { duration: SPRING_MS, easing: 'linear' },
    )
    swing.onfinish = () => {
      swing = null
    }
  }

  container.addEventListener('touchstart', onStart, { passive: true })
  container.addEventListener('touchmove', onMove, { passive: true })
  container.addEventListener('touchend', onEnd, { passive: true })
  container.addEventListener('touchcancel', onEnd, { passive: true })
  return () => {
    container.removeEventListener('touchstart', onStart)
    container.removeEventListener('touchmove', onMove)
    container.removeEventListener('touchend', onEnd)
    container.removeEventListener('touchcancel', onEnd)
    stopSwing()
    const el = wrapper()
    if (el) el.style.translate = ''
  }
}
