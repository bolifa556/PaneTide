ObjC.import('Foundation')
function run(argv) {
  for (const item of argv) {
    const url = $.NSURL.fileURLWithPath(item)
    if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, null, null))
      throw Error('Unable to move item to Trash')
  }
}
