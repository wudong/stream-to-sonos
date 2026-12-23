// Progressive enhancement only: copy buttons. The site works without script.
(function () {
  'use strict';
  if (!navigator.clipboard) return;
  document.querySelectorAll('button[data-copy]').forEach(function (button) {
    var source = document.getElementById(button.getAttribute('data-copy'));
    if (!source) return;
    var label = button.textContent;
    button.hidden = false;
    button.addEventListener('click', function () {
      navigator.clipboard.writeText(source.textContent.trim()).then(function () {
        button.textContent = 'Copied';
        setTimeout(function () { button.textContent = label; }, 1600);
      }, function () {
        button.textContent = 'Copy failed';
        setTimeout(function () { button.textContent = label; }, 1600);
      });
    });
  });
})();
