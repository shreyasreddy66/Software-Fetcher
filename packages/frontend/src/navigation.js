// Sidebar navigation definitions for the Software Fetcher dashboard.
// Icons are Calcite UI icon names (https://developers.arcgis.com/calcite-design-system/icons/).
export const navigationItems = [
  { id: 'overview', label: 'Overview', icon: 'dashboard' },
  { id: 'downloaded', label: 'Auto-downloaded', icon: 'download-to' },
  { id: 'detect', label: 'Detect-only', icon: 'search' },
  { id: 'manual', label: 'Manual', icon: 'lock' },
  { id: 'spocc', label: 'SPOCC Audit', icon: 'certificate' },
  { id: 'upload', label: 'Upload to Nexus', icon: 'upload-to' },
  { id: 'guide', label: 'User Guide', icon: 'book' },
];

export const pageDetails = {
  overview: ['Software overview', 'Latest tracked versions, downloads, and updates across all sources'],
  downloaded: ['Auto-downloaded software', 'Installers fetched automatically and delivered to their destinations'],
  detect: ['Detect-only software', 'A new version is reported so you can grab it — never downloaded automatically'],
  manual: ['Manual software', "Licensed or blocked installers — obtained by hand, detected where a feed exists"],
  spocc: ['SPOCC dependency audit', 'Approval status of the software delivered to Nexus, checked against SPOCC'],
  upload: ['Upload to Nexus', 'Drag and drop installers to upload them to the Nexus repository'],
  guide: ['User guide', 'How Software Fetcher works and how to use every feature'],
};
