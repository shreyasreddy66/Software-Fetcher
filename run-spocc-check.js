const fs = require('fs');
const SPOCC = require('@Enterprise-GIS/spocc-check')

SPOCC.ExecuteSPOCCCheck(["./package.json","./packages/fetcher/package.json","./packages/frontend/package.json"], true, process.env.SPOCC_API_TOKEN, false).then((results) => {
    console.log(JSON.stringify(results));
    
    SPOCC.SaveOutput(results, 'spocc-audit', 'excel');
    SPOCC.SaveOutput(results, 'spocc-audit', 'json');
})
