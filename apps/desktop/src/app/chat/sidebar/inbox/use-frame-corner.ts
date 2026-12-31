import { type RefObject, useLayoutEffect } from 'react'

const NEAR_PX = 3

/** Tells the frame while this panel fills its bottom-left corner: the panel then rounds that corner itself, where the
 *  frame would cover it. */
export function useFrameCorner(panel: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const element = panel.current
    const frame = element?.closest<HTMLElement>("[data-slot='layout-tree']")

    if (!element || !frame) {
      return
    }

    const place = () => {
      const [inner, outer] = [element.getBoundingClientRect(), frame.getBoundingClientRect()]
      const fills =
        inner.width > 0 &&
        Math.abs(inner.left - outer.left) < NEAR_PX &&
        Math.abs(inner.bottom - outer.bottom) < NEAR_PX

      frame.toggleAttribute('data-inbox-corner', fills)
    }

    const observer = new ResizeObserver(place)
    observer.observe(element)
    observer.observe(frame)
    place()

    return () => {
      observer.disconnect()
      frame.removeAttribute('data-inbox-corner')
    }
  }, [panel])
}
