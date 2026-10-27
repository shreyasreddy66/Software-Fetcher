// Sidebar navigation definitions for the Software Fetcher dashboard.
// Icons are Calcite UI icon names (https://developers.arcgis.com/calcite-design-system/icons/).
export const navigationItems = [
  { id: 'overview', label: 'Overview', icon: 'dashboard' },
  { id: 'software', label: 'Software', icon: 'download-to' },
  { id: 'spocc', label: 'SPOCC Audit', icon: 'certificate' },
  { id: 'upload', label: 'Upload to Nexus', icon: 'upload-to' },
  { id: 'guide', label: 'User Guide', icon: 'book' },
];

export const pageDetails = {
  overview: ['Software overview', 'Latest tracked versions, downloads, and updates across all sources'],
  software: ['Software', 'All tracked software in one list — sort, filter, and spot new updates'],
  spocc: ['SPOCC dependency audit', 'Approval status of the software delivered to Nexus, checked against SPOCC'],
  upload: ['Upload to Nexus', 'Drag and drop installers to upload them to the Nexus repository'],
  guide: ['User guide', 'How Software Fetcher works and how to use every feature'],
};
