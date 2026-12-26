import { describe, expect, it } from 'vitest';
import { stripImageMetadata } from './strip-metadata';

// 24x16 pictures written by a real encoder with GPS, camera name "SECRETCAM",
// a comment and (JPEG) bytes after the end of the picture; rotation flag 6.
const FILES = {
  jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/4QCqRXhpZgAATU0AKgAAAAgAAwEPAAIAAAAKAAAAMgESAAMAAAABAAYAAIglAAQAAAABAAAAPAAAAABTRUNSRVRDQU0AAAQAAQACAAAAAk4AAAAAAgAFAAAAAwAAAHIAAwACAAAAAkUAAAAABAAFAAAAAwAAAIoAAAAAAAAAMgAAAAEAAAAbAAAAAQAAAAMAAAACAAAAHgAAAAEAAAAfAAAAAQAAAAUAAAAC//4AEFNFQ1JFVENBTSBub3Rl/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8IAEQgAEAAYAwEiAAIRAQMRAf/EABYAAQEBAAAAAAAAAAAAAAAAAAUGAP/EABYBAQEBAAAAAAAAAAAAAAAAAAQCBv/aAAwDAQACEAMQAAABhkn1xHm9a6tJ/8QAGBAAAwEBAAAAAAAAAAAAAAAAAAIEAwH/2gAIAQEAAQUCScSYSUynMphcecP/xAAaEQACAgMAAAAAAAAAAAAAAAAABQEDBBES/9oACAEDAQE/AcRlopZTyf/EABsRAQABBQEAAAAAAAAAAAAAAAIAAQMEERMh/9oACAECAQE/AbT6xPGFdJez/8QAFhAAAwAAAAAAAAAAAAAAAAAAACAx/9oACAEBAAY/Alh//8QAFxABAQEBAAAAAAAAAAAAAAAAAGEhAf/aAAgBAQABPyGaSSKDN11//9oADAMBAAIAAwAAABAL/wD/xAAWEQEBAQAAAAAAAAAAAAAAAAABACH/2gAIAQMBAT8QybJKN//EABgRAQEAAwAAAAAAAAAAAAAAAAEAEVGh/9oACAECAQE/EKPT4aF6CX//xAAaEAADAQADAAAAAAAAAAAAAAAAARHBQWFx/9oACAEBAAE/ELTJeZLTJSGsyMEnTXHp/9lTRUNSRVRDQU0gdHJhaWxlcg==',
  png: 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAEXRFWHRDb21tZW50AFNFQ1JFVENBTQnl4XEAAACiZVhJZk1NACoAAAAIAAMBDwACAAAACgAAADIBEgADAAAAAQAGAACIJQAEAAAAAQAAADwAAAAAU0VDUkVUQ0FNAAAEAAEAAgAAAAJOAAAAAAIABQAAAAMAAAByAAMAAgAAAAJFAAAAAAQABQAAAAMAAACKAAAAAAAAADIAAAABAAAAGwAAAAEAAAADAAAAAgAAAB4AAAABAAAAHwAAAAEAAAAFAAAAAvd7eQ8AAABtSURBVHicrdI5DoAwEATBNvdhs0gg/v9UIhCnWdtIlUzS0Rig+0OBACbdHsoSHUN5ikuoiHYPlXEeQ1WEt1AdyhNqgvhDrd5nSPttTajXUIaslwOrD7knAzhYwAWFhjOBeZ+hIQGBEQSmbQrICtc9CrTJNauLAAAAAElFTkSuQmCC',
  webp: 'UklGRm4BAABXRUJQVlA4WAoAAAAMAAAAFwAADwAAVlA4II4AAADQBACdASoYABAAPm0wk0YkIyGhMAgAgA2JbACdMoRwN4B+KvCBEANcrBQDiGjWAAD+/4vqBo3iAvZrmeGs9MG/Zkn8rZxMbRQf+Rexh19mmnyz6BLgvqpn3S/SU3JT6GrRZvXDRaZPOhgJ8PlB7//Q6DQVnFVBzk/dZRv5nB2LsX900z/FTSqRS8T5AsgARVhJRqIAAABNTQAqAAAACAADAQ8AAgAAAAoAAAAyARIAAwAAAAEABgAAiCUABAAAAAEAAAA8AAAAAFNFQ1JFVENBTQAABAABAAIAAAACTgAAAAACAAUAAAADAAAAcgADAAIAAAACRQAAAAAEAAUAAAADAAAAigAAAAAAAAAyAAAAAQAAABsAAAABAAAAAwAAAAIAAAAeAAAAAQAAAB8AAAABAAAABQAAAAJYTVAgEAAAADx4PlNFQ1JFVENBTTwveD4=',
};
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const text = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');

describe('stripImageMetadata', () => {
  it.each(Object.entries(FILES))('removes the camera, comment and GPS block from a %s', (_kind, b64) => {
    const raw = bytes(b64);
    expect(text(raw)).toContain('SECRETCAM');
    const out = stripImageMetadata(raw)!;
    expect(out.length).toBeLessThan(raw.length);
    expect(text(out)).not.toContain('SECRETCAM');
    // Cleaning twice changes nothing: the result is a well-formed file.
    expect(stripImageMetadata(out)).toEqual(out);
  });

  it('keeps the rotation of a phone JPEG, so it is not shown sideways', () => {
    const out = stripImageMetadata(bytes(FILES.jpeg))!;
    expect([...out.subarray(0, 4)]).toEqual([0xff, 0xd8, 0xff, 0xe1]);
    expect(out[29 + 2]).toBe(6);
    expect([...out.subarray(-2)]).toEqual([0xff, 0xd9]);
  });

  it('refuses bytes that are not a picture', () => {
    expect(stripImageMetadata(new TextEncoder().encode('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(stripImageMetadata(bytes(FILES.jpeg).slice(0, 40))).toBeNull();
  });
});
