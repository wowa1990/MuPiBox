import { BOUNCE_MAX, EdgeBounceGesture, rubberBand, springOffset, springSteps } from './edge-bounce'

describe('edge bounce', () => {
  it('follows the finger less and less, up to a limit', () => {
    expect(rubberBand(0)).toBe(0)
    expect(rubberBand(-10)).toBe(0)
    expect(rubberBand(50)).toBeGreaterThan(0)
    expect(rubberBand(50)).toBeLessThan(50)
    expect(rubberBand(200)).toBeGreaterThan(rubberBand(100))
    expect(rubberBand(100000)).toBe(BOUNCE_MAX)
  })

  it('gets heavier the further it is pulled: every next 50 px give less than the 50 before', () => {
    const gain = (from: number) => rubberBand(from + 50) - rubberBand(from)
    expect(gain(0)).toBeGreaterThan(gain(50))
    expect(gain(50)).toBeGreaterThan(gain(150))
    expect(gain(150)).toBeGreaterThan(gain(300))
  })

  it('springs back over the mark and settles in it', () => {
    expect(springOffset(80, 0)).toBe(80)
    const path = Array.from({ length: 60 }, (_, i) => springOffset(80, i * 15))
    expect(Math.min(...path)).toBeLessThan(-10) // over the mark, to the other side
    expect(Math.max(...path.slice(20))).toBeGreaterThan(0) // and back again
    expect(springOffset(80, 5000)).toBe(0)
    expect(springOffset(-80, 300)).toBeCloseTo(-springOffset(80, 300), 6) // from the other end it is the mirror
    const steps = springSteps(60)
    expect(steps[0]).toBe(60)
    expect(steps[steps.length - 1]).toBe(0)
  })

  it('draws the row away from the start when it is pulled to the right there', () => {
    const g = new EdgeBounceGesture()
    g.begin(100, 100)
    expect(g.move(140, 102, 0, 1000)).toBeGreaterThan(0)
    expect(g.move(100, 102, 0, 1000)).toBe(0)
  })

  it('draws the row away from the end when it is pulled to the left there', () => {
    const g = new EdgeBounceGesture()
    g.begin(300, 100)
    expect(g.move(250, 100, 500, 1000)).toBe(0) // in the middle: a normal scroll
    expect(g.move(230, 100, 1000, 1000)).toBeLessThan(0) // at the end, going on
    expect(g.move(150, 100, 1000, 1000)).toBeLessThan(g.move(200, 100, 1000, 1000))
  })

  it('does nothing for a finger that goes up or down, or inwards at the start', () => {
    const g = new EdgeBounceGesture()
    g.begin(300, 100)
    expect(g.move(300, 200, 0, 1000)).toBe(0)
    expect(g.move(340, 260, 0, 1000)).toBe(0)
    g.begin(300, 100)
    expect(g.move(250, 100, 0, 1000)).toBe(0)
  })
})
