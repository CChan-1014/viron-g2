// What the wearer asks for with a deliberate signal. No SDK calls here, so
// this file runs in Node for tests.
//
// Scenario 04 of the Viron specification: a silent trigger with two answers,
// start the capture or stand down. The default is no operation.
//
//   2 jaw clenches, or a swipe on a temple   the glasses ask: "SOS?"
//   then nod, 2 jaw clenches, or a tap       yes: the phone starts the capture
//   then shake, a swipe, or no answer        no: nothing occurs
//
// The same signals stop a capture that is on. One signal alone never starts
// a capture: an accident needs two in 6 seconds.
//
//   2 blinks, while the wearer stands still  the phone reads the sign

export type Signal = 'clench2' | 'blink2' | 'nod' | 'shake' | 'tap' | 'swipe'
export type Action = { do: 'sos'; want: boolean; by: string } | { do: 'read' }

export const TIMES = {
  promptMs: 6000, // time for the answer
  ackMs: 2500, // time for the phone to say that it did it
  flashMs: 3000, // time that a result shows
}

export class Intent {
  sos = false // the phone says that the capture is on
  pictures = 0 // pictures that the phone has saved in this capture
  private prompt: { want: boolean; opened: string; until: number } | null = null
  private wait: { want: boolean; until: number } | null = null
  private flash = ''
  private flashUntil = 0

  // `now` is a steady clock in milliseconds, for all calls.

  promptOpen(now: number): boolean {
    if (this.prompt && now > this.prompt.until) this.prompt = null
    return this.prompt != null
  }

  // `paused`: the wearer stands still, from the phone.
  signal(s: Signal, now: number, paused: boolean): Action[] {
    if (this.promptOpen(now)) {
      const p = this.prompt!
      if (s === 'nod' || s === 'tap' || s === 'clench2') {
        this.prompt = null
        this.wait = { want: p.want, until: now + TIMES.ackMs }
        return [{ do: 'sos', want: p.want, by: `${p.opened}+${s}` }]
      }
      if (s === 'shake' || s === 'swipe') {
        this.prompt = null
        this.show('Cancelled', now, 2000)
      }
      return []
    }
    if (s === 'clench2' || s === 'swipe') {
      this.prompt = { want: !this.sos, opened: s, until: now + TIMES.promptMs }
      this.flashUntil = 0
      return []
    }
    // The camera reads a sign only while the wearer stands still.
    if (s === 'blink2' && paused) return [{ do: 'read' }]
    return []
  }

  // The phone reports the state of the capture.
  phone(on: boolean, pictures: number, now: number): void {
    if (on !== this.sos || this.wait) this.show(on ? '● SOS on' : 'SOS off', now, TIMES.flashMs)
    this.sos = on
    this.pictures = pictures
    this.wait = null
  }

  private show(text: string, now: number, ms: number): void {
    this.flash = text
    this.flashUntil = now + ms
  }

  // One short line for the bottom of the glasses display, while the glasses
  // ask or answer. Only the wearer sees the display. While a capture is on,
  // the display also has a small mark all the time (`Policy.mark`).
  text(now: number): string {
    if (this.promptOpen(now)) return `${this.prompt!.want ? 'SOS?' : 'Stop SOS?'}  nod or clench = yes`
    if (this.wait) {
      if (now <= this.wait.until) return 'SOS ...'
      this.wait = null
      this.show('SOS: no answer from the phone', now, 4000)
    }
    return now < this.flashUntil ? this.flash : ''
  }

  // The line for the page on the phone.
  status(now: number): string {
    if (this.promptOpen(now)) return this.prompt!.want ? 'Asks: start?' : 'Asks: stop?'
    return this.sos ? `On, ${this.pictures} pictures` : 'Off'
  }
}
