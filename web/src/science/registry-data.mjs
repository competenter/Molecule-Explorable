// Curated registry (generated from the reference implementation's registry.py by wasm/parity/make_registry.py).
export const REGISTRY = [
 {
  "aliases": [
   "ethyl alcohol"
  ],
  "atomIdsByMap": {
   "101": "ethanol:C1",
   "102": "ethanol:C2",
   "103": "ethanol:O1"
  },
  "displayName": "Ethanol",
  "id": "ethanol",
  "inputSmiles": "[CH3:101][CH2:102][OH:103]",
  "lesson": "Same-formula connectivity contrast with dimethyl ether.",
  "sourceKind": "curated",
  "tags": [
   "alcohol",
   "polar"
  ]
 },
 {
  "aliases": [
   "methoxymethane",
   "DME"
  ],
  "atomIdsByMap": {
   "201": "dme:C1",
   "202": "dme:O1",
   "203": "dme:C2"
  },
  "displayName": "Dimethyl ether",
  "id": "dimethyl-ether",
  "inputSmiles": "[CH3:201][O:202][CH3:203]",
  "lesson": "Same-formula connectivity contrast with ethanol.",
  "sourceKind": "curated",
  "tags": [
   "ether"
  ]
 },
 {
  "aliases": [
   "propionaldehyde"
  ],
  "atomIdsByMap": {
   "301": "propanal:C1",
   "302": "propanal:C2",
   "303": "propanal:C3",
   "304": "propanal:O1"
  },
  "displayName": "Propanal",
  "id": "propanal",
  "inputSmiles": "[CH3:301][CH2:302][CH:303]=[O:304]",
  "lesson": "Terminal carbonyl in the C3H6O isomer pair.",
  "sourceKind": "curated",
  "tags": [
   "aldehyde",
   "carbonyl"
  ]
 },
 {
  "aliases": [
   "acetone"
  ],
  "atomIdsByMap": {
   "311": "propanone:C1",
   "312": "propanone:C2",
   "313": "propanone:O1",
   "314": "propanone:C3"
  },
  "displayName": "Propanone (acetone)",
  "id": "propanone",
  "inputSmiles": "[CH3:311][C:312](=[O:313])[CH3:314]",
  "lesson": "Internal carbonyl in the C3H6O isomer pair.",
  "sourceKind": "curated",
  "tags": [
   "ketone",
   "carbonyl"
  ]
 },
 {
  "aliases": [],
  "atomIdsByMap": {
   "321": "butane:C1",
   "322": "butane:C2",
   "323": "butane:C3",
   "324": "butane:C4"
  },
  "displayName": "Butane",
  "id": "butane",
  "inputSmiles": "[CH3:321][CH2:322][CH2:323][CH3:324]",
  "lesson": "Straight-chain member of the C4H10 branching pair.",
  "sourceKind": "curated",
  "tags": [
   "alkane",
   "straight-chain"
  ]
 },
 {
  "aliases": [
   "2-methylpropane"
  ],
  "atomIdsByMap": {
   "331": "isobutane:C1",
   "332": "isobutane:C2",
   "333": "isobutane:C3",
   "334": "isobutane:C4"
  },
  "displayName": "Isobutane (2-methylpropane)",
  "id": "isobutane",
  "inputSmiles": "[CH3:331][CH:332]([CH3:333])[CH3:334]",
  "lesson": "Branched member of the C4H10 branching pair.",
  "sourceKind": "curated",
  "tags": [
   "alkane",
   "branched"
  ]
 },
 {
  "aliases": [
   "ethanoic acid"
  ],
  "atomIdsByMap": {
   "341": "acetic-acid:C1",
   "342": "acetic-acid:C2",
   "343": "acetic-acid:O1",
   "344": "acetic-acid:O2"
  },
  "displayName": "Acetic acid",
  "id": "acetic-acid",
  "inputSmiles": "[CH3:341][C:342](=[O:343])[OH:344]",
  "lesson": "A familiar two-oxygen carboxylic acid.",
  "sourceKind": "curated",
  "tags": [
   "carboxylic-acid"
  ]
 },
 {
  "aliases": [],
  "atomIdsByMap": {
   "351": "methylamine:C1",
   "352": "methylamine:N1"
  },
  "displayName": "Methylamine",
  "id": "methylamine",
  "inputSmiles": "[CH3:351][NH2:352]",
  "lesson": "Introduces nitrogen-containing donor and acceptor rules.",
  "sourceKind": "curated",
  "tags": [
   "amine",
   "nitrogen-containing"
  ]
 },
 {
  "aliases": [],
  "atomIdsByMap": {
   "361": "benzene:C1",
   "362": "benzene:C2",
   "363": "benzene:C3",
   "364": "benzene:C4",
   "365": "benzene:C5",
   "366": "benzene:C6"
  },
  "displayName": "Benzene",
  "id": "benzene",
  "inputSmiles": "[cH:361]1[cH:362][cH:363][cH:364][cH:365][cH:366]1",
  "lesson": "Aromatic ring representation; not an isomer of cyclohexane.",
  "sourceKind": "curated",
  "tags": [
   "aromatic",
   "ring"
  ]
 },
 {
  "aliases": [],
  "atomIdsByMap": {
   "371": "cyclohexane:C1",
   "372": "cyclohexane:C2",
   "373": "cyclohexane:C3",
   "374": "cyclohexane:C4",
   "375": "cyclohexane:C5",
   "376": "cyclohexane:C6"
  },
  "displayName": "Cyclohexane",
  "id": "cyclohexane",
  "inputSmiles": "[CH2:371]1[CH2:372][CH2:373][CH2:374][CH2:375][CH2:376]1",
  "lesson": "Saturated ring contrasted with aromatic benzene.",
  "sourceKind": "curated",
  "tags": [
   "alkane",
   "ring"
  ]
 }
];
