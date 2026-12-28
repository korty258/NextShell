// Release assets verified independently against the public GitHub release metadata.
const releases = {
  '11-lite':'bda9668ea431bc217144432021e8d59fc5211f78b1f7326b71f9d312d99b8bee',
  '11-full':'f0a5bad2274115440a9e15d18f616073ace15e49c5b54cde1bdf91fdf7f2a19f',
  '12-lite':'523c3ab94c4fcaaf3deffe79096b432a2173a5d846ce6dfcdcbc25663bde5616',
  '12-full':'6bccf5bed05604c8dd74dc4624281175a8827ac6f65e5ec93f984c05c17a41cc'
};
const binaries = {
  '11-lite':'76c8e7a845048253512ec2de96eef3bb49ecf80326abd32ff81fd79d78001da9',
  '11-full':'fd62d8e00efe0edc322e9e29b4f56d6c9827e417c251367977dc3f959b3adda6',
  '12-lite':'e8a934fa03dae2756af3fc0cf1f90c7fb7a311c761a39a8f89eba6028f3ef142',
  '12-full':'7217d41b2f18af9148b0aa1c94f29a08e9c0aad045637cbac0f866f3c074ad56'
};
const resources = {
  'dbip-city-lite.mmdb':'dc396b232a99182db699de768ac8348556b8c6a4c7c5b2bd50620c521560a9dd',
  'ip2region.xdb':'a29fb3e8b204dfdf45b9bc082e12845b5eaac18cd467849d2888baa9fde383c8'
};
const steps = [
  ['old-lite','11-lite','seed'],
  ['upgrade-lite','12-lite','connect'],
  ['uninstall-lite'],
  ['fresh-full','12-full','observe'],
  ['uninstall-full'],
  ['fresh-lite','12-lite','observe'],
  ['lite-to-full','12-full','observe'],
  ['uninstall-converted-full'],
  ['old-full','11-full','observe'],
  ['upgrade-full','12-full','connect'],
  ['full-to-lite','12-lite','observe'],
  ['uninstall-converted-lite'],
  ['restore-full','12-full','observe'],
  ['remove-restored-full'],
  ['lite-after-full-uninstall','12-lite','remove'],
  ['uninstall-final']
];
module.exports={releases,binaries,resources,steps};
