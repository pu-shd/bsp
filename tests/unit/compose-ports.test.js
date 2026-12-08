/**
 * The API drives a signed-in Drupal session and VNC runs without a password,
 * so docker-compose must publish every port on the loopback interface only.
 * "3000:3000" publishes on all interfaces, reachable from the local network.
 */

const fs = require('fs');
const path = require('path');

const compose = fs.readFileSync(path.join(__dirname, '..', '..', 'docker-compose.yml'), 'utf8');

function publishedPorts(text) {
  const ports = [];
  let inPorts = false;
  let indent = 0;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const key = /^(\s*)ports:\s*$/.exec(line);
    if (key) { inPorts = true; indent = key[1].length; continue; }
    if (inPorts) {
      const item = /^(\s*)-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line);
      if (item && item[1].length > indent) { ports.push(item[2].trim()); continue; }
      inPorts = false;
    }
  }
  return ports;
}

describe('docker-compose.yml', () => {
  const ports = publishedPorts(compose);

  test('publishes the API, noVNC and VNC ports', () => {
    expect(ports).toHaveLength(3);
  });

  test.each(publishedPorts(compose))('publishes %s on 127.0.0.1 only', (mapping) => {
    expect(mapping).toMatch(/^127\.0\.0\.1:/);
  });
});
